package desktop

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	maxLineBytes = 8 << 20
)

var requestTimeout = 60 * time.Second

var supportedProtocolVersions = map[string]bool{
	"2024-11-05": true,
	"2025-03-26": true,
	"2025-06-18": true,
	"2025-11-25": true,
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *rpcError) Error() string {
	return fmt.Sprintf("desktop server error %d: %s", e.Code, truncateText(e.Message, maxErrorText))
}

type rpcMessage struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
	Result  json.RawMessage `json:"result"`
	Error   *rpcError       `json:"error"`
}

type contentBlock struct {
	Type string
	Text string
	URI  string
}

type callResult struct {
	Content           []contentBlock
	IsError           bool
	StructuredContent json.RawMessage
}

type session struct {
	cmd      *exec.Cmd
	stdin    io.WriteCloser
	lines    chan []byte
	stopCh   chan struct{}
	stopOnce sync.Once
	readDone chan struct{}
	waitDone chan struct{}

	errMu   sync.Mutex
	readErr error

	nextID int64
}

func startSession(ctx context.Context, command string, args []string) (*session, error) {
	cmd := exec.Command(command, args...)
	cmd.Env = childEnv(os.Environ())
	setProcAttrs(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("start desktop server: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("start desktop server: %w", err)
	}
	cmd.Stderr = io.Discard
	s := &session{
		cmd:      cmd,
		stdin:    stdin,
		lines:    make(chan []byte, 32),
		stopCh:   make(chan struct{}),
		readDone: make(chan struct{}),
		waitDone: make(chan struct{}),
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start desktop server: %w", err)
	}
	go s.readLoop(stdout)
	go func() {
		<-s.readDone
		_ = cmd.Wait()
		close(s.waitDone)
	}()

	timeout := requestTimeout
	hsCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	initParams := map[string]any{
		"protocolVersion": protocolVersion,
		"capabilities":    map[string]any{},
		"clientInfo":      map[string]any{"name": "marvin-desktop", "version": "0.1.0"},
	}
	raw, err := s.request(hsCtx, "initialize", initParams)
	if err != nil {
		s.stop()
		return nil, fmt.Errorf("initialize: %w", err)
	}
	if err := validateInitializeResult(raw); err != nil {
		s.stop()
		return nil, fmt.Errorf("initialize: %w", err)
	}
	if err := s.notify(hsCtx, "notifications/initialized", nil); err != nil {
		s.stop()
		return nil, fmt.Errorf("initialized notification: %w", err)
	}
	return s, nil
}

func validateInitializeResult(raw json.RawMessage) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return errors.New("result is not a JSON object")
	}
	var res struct {
		ProtocolVersion *string                    `json:"protocolVersion"`
		Capabilities    map[string]json.RawMessage `json:"capabilities"`
	}
	if err := json.Unmarshal(trimmed, &res); err != nil {
		return fmt.Errorf("invalid result: %v", err)
	}
	if res.ProtocolVersion == nil || *res.ProtocolVersion == "" {
		return errors.New("missing protocolVersion")
	}
	if !supportedProtocolVersions[*res.ProtocolVersion] {
		return fmt.Errorf("unsupported protocolVersion %q", truncateText(*res.ProtocolVersion, 64))
	}
	if res.Capabilities == nil {
		return errors.New("missing capabilities")
	}
	toolsRaw, ok := res.Capabilities["tools"]
	if !ok {
		return errors.New("server does not advertise the tools capability")
	}
	tools := bytes.TrimSpace(toolsRaw)
	if len(tools) == 0 || tools[0] != '{' {
		return errors.New("tools capability is not an object")
	}
	return nil
}

func (s *session) readLoop(r io.Reader) {
	defer close(s.readDone)
	defer close(s.lines)
	br := bufio.NewReaderSize(r, 64<<10)
	for {
		line, err := readLineLimited(br, maxLineBytes)
		if err != nil {
			if !errors.Is(err, io.EOF) {
				s.errMu.Lock()
				s.readErr = err
				s.errMu.Unlock()
			}
			return
		}
		line = bytes.TrimSpace(line)
		if len(line) == 0 {
			continue
		}
		select {
		case s.lines <- line:
		case <-s.stopCh:
			return
		}
	}
}

var errLineTooLong = fmt.Errorf("desktop server response exceeded %d bytes", maxLineBytes)

func readLineLimited(br *bufio.Reader, limit int) ([]byte, error) {
	var buf []byte
	for {
		chunk, err := br.ReadSlice('\n')
		if len(buf)+len(chunk) > limit {
			return nil, errLineTooLong
		}
		buf = append(buf, chunk...)
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if err != nil {
			if errors.Is(err, io.EOF) && len(buf) > 0 {
				return buf, nil
			}
			return nil, err
		}
		return buf, nil
	}
}

func (s *session) notify(ctx context.Context, method string, params any) error {
	timeout := requestTimeout
	nCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	msg := map[string]any{"jsonrpc": "2.0", "method": method}
	if params != nil {
		msg["params"] = params
	}
	b, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	if err := s.writeLine(nCtx, b); err != nil {
		if nCtx.Err() != nil {
			return timeoutErr(ctx, timeout)
		}
		return err
	}
	return nil
}

func (s *session) request(ctx context.Context, method string, params any) (json.RawMessage, error) {
	timeout := requestTimeout
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	s.nextID++
	id := s.nextID
	msg := map[string]any{"jsonrpc": "2.0", "id": id, "method": method}
	if params != nil {
		msg["params"] = params
	}
	b, err := json.Marshal(msg)
	if err != nil {
		return nil, err
	}
	if err := s.writeLine(callCtx, b); err != nil {
		if callCtx.Err() != nil {
			return nil, timeoutErr(ctx, timeout)
		}
		return nil, err
	}

	wantID := strconv.FormatInt(id, 10)
	for {
		select {
		case <-callCtx.Done():
			return nil, timeoutErr(ctx, timeout)
		case line, ok := <-s.lines:
			if !ok {
				return nil, s.closedError()
			}
			var m rpcMessage
			if err := json.Unmarshal(line, &m); err != nil {
				return nil, fmt.Errorf("desktop server sent invalid JSON: %v", err)
			}
			if m.Method != "" {
				if len(m.ID) > 0 && string(bytes.TrimSpace(m.ID)) != "null" {
					if err := s.rejectServerRequest(callCtx, m.ID, m.Method); err != nil {
						if callCtx.Err() != nil {
							return nil, timeoutErr(ctx, timeout)
						}
						return nil, err
					}
				}
				continue
			}
			if string(bytes.TrimSpace(m.ID)) != wantID {
				continue
			}
			if m.Error != nil {
				return nil, m.Error
			}
			result := bytes.TrimSpace(m.Result)
			if len(result) == 0 {
				return nil, errors.New("desktop server response missing result")
			}
			return m.Result, nil
		}
	}
}

func timeoutErr(caller context.Context, timeout time.Duration) error {
	if err := caller.Err(); err != nil {
		return fmt.Errorf("desktop call: %w", err)
	}
	return fmt.Errorf("desktop call timed out after %s: %w", timeout, context.DeadlineExceeded)
}

func (s *session) rejectServerRequest(ctx context.Context, id json.RawMessage, method string) error {
	resp := map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"error": map[string]any{
			"code":    -32601,
			"message": "method not supported by marvin desktop client: " + truncateText(method, 128),
		},
	}
	b, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	return s.writeLine(ctx, b)
}

func (s *session) writeLine(ctx context.Context, b []byte) error {
	b = append(append([]byte(nil), b...), '\n')
	ch := make(chan error, 1)
	go func() {
		_, err := s.stdin.Write(b)
		ch <- err
	}()
	select {
	case err := <-ch:
		if err != nil {
			return fmt.Errorf("write to desktop server: %w", err)
		}
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-s.stopCh:
		return errors.New("desktop server stopped")
	}
}

func (s *session) callTool(ctx context.Context, upstream string, args map[string]any) (string, bool, error) {
	params := map[string]any{"name": upstream, "arguments": args}
	raw, err := s.request(ctx, "tools/call", params)
	if err != nil {
		var re *rpcError
		if errors.As(err, &re) {
			return "", true, err
		}
		return "", false, err
	}
	res, err := parseCallResult(raw)
	if err != nil {
		return "", false, fmt.Errorf("invalid tools/call result: %v", err)
	}
	text := renderResult(res)
	if res.IsError {
		if strings.TrimSpace(text) == "" {
			return "", true, errors.New("desktop tool failed")
		}
		return "", true, fmt.Errorf("desktop tool failed: %s", truncateText(text, maxErrorText))
	}
	if res.StructuredContent == nil && strings.TrimSpace(joinedText(res.Content)) == "" {
		return "", false, errors.New("invalid tools/call result: missing text evidence")
	}
	if len(text) > maxResultBytes {
		text = truncateText(text, maxResultBytes) + "\n[output truncated]"
	}
	return text, true, nil
}

func parseCallResult(raw json.RawMessage) (*callResult, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, errors.New("result is not a JSON object")
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &top); err != nil {
		return nil, errors.New("result is not a JSON object")
	}
	res := &callResult{}
	if v, ok := top["isError"]; ok {
		switch string(bytes.TrimSpace(v)) {
		case "true":
			res.IsError = true
		case "false":
			res.IsError = false
		default:
			return nil, errors.New("isError is not a boolean")
		}
	}
	contentRaw, ok := top["content"]
	if !ok {
		return nil, errors.New("missing content")
	}
	contentTrim := bytes.TrimSpace(contentRaw)
	if len(contentTrim) == 0 || contentTrim[0] != '[' {
		return nil, errors.New("content is not an array")
	}
	var blocks []json.RawMessage
	if err := json.Unmarshal(contentTrim, &blocks); err != nil {
		return nil, errors.New("content is not an array")
	}
	for i, block := range blocks {
		cb, err := parseContentBlock(block)
		if err != nil {
			return nil, fmt.Errorf("content[%d]: %v", i, err)
		}
		res.Content = append(res.Content, cb)
	}
	if v, ok := top["structuredContent"]; ok {
		st := bytes.TrimSpace(v)
		if !bytes.Equal(st, []byte("null")) {
			if len(st) == 0 || st[0] != '{' {
				return nil, errors.New("structuredContent is not an object")
			}
			res.StructuredContent = append(json.RawMessage(nil), st...)
		}
	}
	return res, nil
}

func parseContentBlock(raw json.RawMessage) (contentBlock, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return contentBlock{}, errors.New("block is not an object")
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &fields); err != nil {
		return contentBlock{}, errors.New("block is not an object")
	}
	typ, err := requiredString(fields["type"])
	if err != nil {
		return contentBlock{}, errors.New("missing or invalid type")
	}
	switch typ {
	case "text":
		text, err := requiredString(fields["text"])
		if err != nil {
			return contentBlock{}, errors.New("text block missing text")
		}
		return contentBlock{Type: typ, Text: text}, nil
	case "image", "audio":
		if _, err := requiredString(fields["data"]); err != nil {
			return contentBlock{}, fmt.Errorf("%s block missing data", typ)
		}
		if _, err := requiredString(fields["mimeType"]); err != nil {
			return contentBlock{}, fmt.Errorf("%s block missing mimeType", typ)
		}
		return contentBlock{Type: typ}, nil
	case "resource_link":
		uri, err := requiredString(fields["uri"])
		if err != nil {
			return contentBlock{}, errors.New("resource_link block missing uri")
		}
		return contentBlock{Type: typ, URI: uri}, nil
	default:
		return contentBlock{Type: typ}, nil
	}
}

func requiredString(raw json.RawMessage) (string, error) {
	if len(raw) == 0 {
		return "", errors.New("missing")
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '"' {
		return "", errors.New("not a string")
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return "", err
	}
	return s, nil
}

func joinedText(blocks []contentBlock) string {
	parts := make([]string, 0, len(blocks))
	for _, block := range blocks {
		if block.Type == "text" {
			parts = append(parts, block.Text)
		}
	}
	return strings.Join(parts, "\n")
}

func renderResult(res *callResult) string {
	hasMeaningfulText := strings.TrimSpace(joinedText(res.Content)) != ""
	parts := make([]string, 0, len(res.Content)+1)
	for _, block := range res.Content {
		switch block.Type {
		case "text":
			if hasMeaningfulText || res.StructuredContent == nil {
				parts = append(parts, block.Text)
			}
		case "image":
			parts = append(parts, "[image omitted]")
		case "audio":
			parts = append(parts, "[audio omitted]")
		case "resource_link":
			parts = append(parts, "[resource_link: "+truncateText(block.URI, 512)+"]")
		default:
			parts = append(parts, "[non-text content omitted]")
		}
	}
	if !hasMeaningfulText && res.StructuredContent != nil {
		var buf bytes.Buffer
		if err := json.Compact(&buf, res.StructuredContent); err == nil {
			parts = append(parts, buf.String())
		} else {
			parts = append(parts, string(res.StructuredContent))
		}
	}
	return strings.Join(parts, "\n")
}

func truncateText(s string, limit int) string {
	if len(s) <= limit {
		return s
	}
	cut := limit
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

func (s *session) closedError() error {
	s.errMu.Lock()
	readErr := s.readErr
	s.errMu.Unlock()
	if readErr != nil && !errors.Is(readErr, io.EOF) {
		return readErr
	}
	return errors.New("desktop server closed its output")
}

func (s *session) dead() bool {
	select {
	case <-s.stopCh:
		return true
	case <-s.readDone:
		return true
	case <-s.waitDone:
		return true
	default:
		return false
	}
}

func (s *session) stop() {
	s.stopOnce.Do(func() {
		close(s.stopCh)
		killProcessTree(s.cmd)
	})
	select {
	case <-s.waitDone:
	case <-time.After(2 * time.Second):
	}
}

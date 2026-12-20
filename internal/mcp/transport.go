package mcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"
)

type endpoint struct {
	name     string
	url      string
	tokenRef string
	client   *Client

	sem       chan struct{}
	sessionID string
	proto     string
	ready     bool
	nextID    int64
}

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      *int64          `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcMessage struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  json.RawMessage `json:"result"`
	Error   *rpcError       `json:"error"`
	Method  string          `json:"method"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

var errRedirect = errors.New("redirect refused")

func rejectRedirect(*http.Request, []*http.Request) error {
	return errRedirect
}

func (ep *endpoint) reset() {
	ep.ready = false
	ep.sessionID = ""
	ep.proto = ""
}

func (ep *endpoint) call(ctx context.Context, token, exposed, upstream string, readOnly bool, args json.RawMessage) (string, error) {
	params, err := json.Marshal(struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	}{Name: upstream, Arguments: args})
	if err != nil {
		return "", fmt.Errorf("tool %q: encode arguments: %w", exposed, err)
	}
	for attempt := 0; ; attempt++ {
		if err := ep.ensureReady(ctx, token); err != nil {
			return "", err
		}
		id := ep.nextID + 1
		ep.nextID = id
		body, err := json.Marshal(rpcRequest{JSONRPC: "2.0", ID: &id, Method: "tools/call", Params: params})
		if err != nil {
			return "", fmt.Errorf("tool %q: encode request: %w", exposed, err)
		}
		resp, err := ep.post(ctx, token, body, true)
		if err != nil {
			return "", err
		}
		if resp.StatusCode == http.StatusNotFound && ep.sessionID != "" {
			ep.reset()
			resp.Body.Close()
			if readOnly && attempt == 0 {
				continue
			}
			if !readOnly {
				return "", fmt.Errorf("tool %q: HTTP status 404: session expired; tool is not read-only, so not retried", exposed)
			}
			return "", fmt.Errorf("tool %q: HTTP status 404: session expired", exposed)
		}
		result, err := readResponse(resp, id, token)
		if err != nil {
			return "", err
		}
		return formatToolResult(exposed, result, token)
	}
}

func (ep *endpoint) ensureReady(ctx context.Context, token string) error {
	if ep.ready {
		return nil
	}
	params, err := json.Marshal(struct {
		ProtocolVersion string              `json:"protocolVersion"`
		Capabilities    map[string]struct{} `json:"capabilities"`
		ClientInfo      struct {
			Name    string `json:"name"`
			Version string `json:"version"`
		} `json:"clientInfo"`
	}{
		ProtocolVersion: protocolVersion,
		Capabilities:    map[string]struct{}{},
		ClientInfo: struct {
			Name    string `json:"name"`
			Version string `json:"version"`
		}{Name: "marvin", Version: "1.0.0"},
	})
	if err != nil {
		return fmt.Errorf("initialize: encode request: %w", err)
	}
	id := ep.nextID + 1
	ep.nextID = id
	body, err := json.Marshal(rpcRequest{JSONRPC: "2.0", ID: &id, Method: "initialize", Params: params})
	if err != nil {
		return fmt.Errorf("initialize: encode request: %w", err)
	}
	resp, err := ep.post(ctx, token, body, false)
	if err != nil {
		return fmt.Errorf("initialize: %w", err)
	}
	sessionID := resp.Header.Get("Mcp-Session-Id")
	result, err := readResponse(resp, id, token)
	if err != nil {
		return fmt.Errorf("initialize: %w", err)
	}
	var ir struct {
		ProtocolVersion string                     `json:"protocolVersion"`
		Capabilities    map[string]json.RawMessage `json:"capabilities"`
	}
	if err := json.Unmarshal(result, &ir); err != nil {
		return errors.New("initialize: invalid result")
	}
	if ir.ProtocolVersion != protocolVersion {
		return fmt.Errorf("initialize: unsupported protocol version %q", truncate(redact(ir.ProtocolVersion, token), 64))
	}
	toolsCap := bytes.TrimSpace(ir.Capabilities["tools"])
	if len(toolsCap) == 0 || toolsCap[0] != '{' {
		return errors.New("initialize: server does not advertise the tools capability")
	}
	if sessionID != "" && (len(sessionID) > 1024 || !visibleASCII(sessionID)) {
		return errors.New("initialize: invalid Mcp-Session-Id header")
	}
	ep.sessionID = sessionID
	ep.proto = ir.ProtocolVersion
	nresp, err := ep.post(ctx, token, []byte(`{"jsonrpc":"2.0","method":"notifications/initialized"}`), true)
	if err != nil {
		ep.reset()
		return fmt.Errorf("initialized notification: %w", err)
	}
	if err := acceptNotification(nresp, token); err != nil {
		ep.reset()
		return fmt.Errorf("initialized notification: %w", err)
	}
	ep.ready = true
	return nil
}

func acceptNotification(resp *http.Response, token string) error {
	defer resp.Body.Close()
	snippet := readSnippet(resp.Body)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return httpStatusError(resp.StatusCode, snippet, token)
	}
	return nil
}

func (ep *endpoint) post(ctx context.Context, token string, body []byte, withSession bool) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ep.url, bytes.NewReader(body))
	if err != nil {
		return nil, fmt.Errorf("build request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if withSession {
		if ep.sessionID != "" {
			req.Header.Set("Mcp-Session-Id", ep.sessionID)
		}
		if ep.proto != "" {
			req.Header.Set("MCP-Protocol-Version", ep.proto)
		}
	}
	resp, err := ep.client.httpClient.Do(req)
	if err != nil {
		if errors.Is(err, errRedirect) {
			return nil, errors.New("redirect refused")
		}
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, fmt.Errorf("request failed: %w", ctxErr)
		}
		var uerr *url.Error
		if errors.As(err, &uerr) {
			return nil, fmt.Errorf("request failed: %w", uerr.Err)
		}
		return nil, fmt.Errorf("request failed: %w", err)
	}
	return resp, nil
}

func readResponse(resp *http.Response, id int64, token string) (json.RawMessage, error) {
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		snippet := readSnippet(resp.Body)
		return nil, httpStatusError(resp.StatusCode, snippet, token)
	}
	ct := resp.Header.Get("Content-Type")
	if ct == "" {
		return nil, errors.New("missing Content-Type")
	}
	mediaType, _, err := mime.ParseMediaType(ct)
	if err != nil {
		return nil, errors.New("invalid Content-Type")
	}
	switch mediaType {
	case "application/json":
		data, err := readBounded(resp.Body, maxResponseBytes)
		if err != nil {
			return nil, err
		}
		if len(bytes.TrimSpace(data)) == 0 {
			return nil, errors.New("empty response body")
		}
		return parseResponse(data, id, token)
	case "text/event-stream":
		return readSSE(resp.Body, id, maxResponseBytes, token)
	default:
		return nil, fmt.Errorf("unexpected Content-Type %q", truncate(redact(mediaType, token), 64))
	}
}

func parseResponse(data []byte, wantID int64, token string) (json.RawMessage, error) {
	var msg rpcMessage
	if err := json.Unmarshal(data, &msg); err != nil {
		return nil, errors.New("invalid JSON-RPC message")
	}
	if msg.JSONRPC != "2.0" {
		return nil, errors.New("invalid JSON-RPC version")
	}
	if msg.Method != "" {
		return nil, errors.New("unexpected JSON-RPC request from server")
	}
	if !idMatches(msg.ID, wantID) {
		return nil, errors.New("JSON-RPC response id does not match request")
	}
	if msg.Error != nil {
		if len(msg.Result) > 0 {
			return nil, errors.New("invalid JSON-RPC response: both result and error")
		}
		return nil, fmt.Errorf("JSON-RPC error %d: %s", msg.Error.Code, truncate(redact(msg.Error.Message, token), maxErrorText))
	}
	if len(msg.Result) == 0 {
		return nil, errors.New("invalid JSON-RPC response: missing result")
	}
	return msg.Result, nil
}

func idMatches(raw json.RawMessage, want int64) bool {
	var buf bytes.Buffer
	if err := json.Compact(&buf, raw); err != nil {
		return false
	}
	return buf.String() == strconv.FormatInt(want, 10)
}

func readSSE(r io.Reader, wantID int64, maxBytes int64, token string) (json.RawMessage, error) {
	lr := &boundedReader{r: r, remaining: maxBytes + 1}
	br := bufio.NewReader(lr)
	var data []string
	event := ""
	for {
		line, err := br.ReadString('\n')
		if lr.overflow {
			return nil, fmt.Errorf("response exceeds %d bytes", maxBytes)
		}
		if len(line) > 0 {
			line = strings.TrimSuffix(line, "\n")
			line = strings.TrimSuffix(line, "\r")
			if line == "" {
				if (event == "" || event == "message") && len(data) > 0 {
					payload := strings.Join(data, "\n")
					if payload != "" {
						result, ok, perr := sseEventResult([]byte(payload), wantID, token)
						if perr != nil {
							return nil, perr
						}
						if ok {
							return result, nil
						}
					}
				}
				data = data[:0]
				event = ""
			} else if !strings.HasPrefix(line, ":") {
				field, value, found := strings.Cut(line, ":")
				if found && strings.HasPrefix(value, " ") {
					value = value[1:]
				}
				switch field {
				case "data":
					data = append(data, value)
				case "event":
					event = value
				}
			}
		}
		if err != nil {
			if err == io.EOF {
				return nil, errors.New("SSE stream ended before JSON-RPC response")
			}
			return nil, fmt.Errorf("read SSE: %w", err)
		}
	}
}

type boundedReader struct {
	r         io.Reader
	remaining int64
	overflow  bool
}

func (b *boundedReader) Read(p []byte) (int, error) {
	if b.remaining <= 0 {
		b.overflow = true
		return 0, errors.New("response too large")
	}
	if int64(len(p)) > b.remaining {
		p = p[:b.remaining]
	}
	n, err := b.r.Read(p)
	b.remaining -= int64(n)
	return n, err
}

func sseEventResult(data []byte, wantID int64, token string) (json.RawMessage, bool, error) {
	var msg struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Method  string          `json:"method"`
	}
	if err := json.Unmarshal(data, &msg); err != nil {
		return nil, false, errors.New("invalid JSON-RPC message in SSE event")
	}
	if msg.JSONRPC != "2.0" {
		return nil, false, errors.New("invalid JSON-RPC version in SSE event")
	}
	if msg.Method != "" {
		return nil, false, nil
	}
	result, err := parseResponse(data, wantID, token)
	if err != nil {
		return nil, false, err
	}
	return result, true, nil
}

func formatToolResult(tool string, raw json.RawMessage, token string) (string, error) {
	var res struct {
		Content           json.RawMessage `json:"content"`
		IsError           json.RawMessage `json:"isError"`
		StructuredContent json.RawMessage `json:"structuredContent"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		return "", fmt.Errorf("tool %q: invalid result", tool)
	}
	isError := false
	if flag := bytes.TrimSpace(res.IsError); len(flag) > 0 {
		switch string(flag) {
		case "true":
			isError = true
		case "false":
		default:
			return "", fmt.Errorf("tool %q: invalid result: isError must be a boolean", tool)
		}
	}
	content := bytes.TrimSpace(res.Content)
	hasContent := len(content) > 0
	var blocks []json.RawMessage
	if hasContent {
		if content[0] != '[' || json.Unmarshal(content, &blocks) != nil {
			return "", fmt.Errorf("tool %q: invalid content", tool)
		}
	}
	structured := bytes.TrimSpace(res.StructuredContent)
	hasStructured := len(structured) > 0 && !bytes.Equal(structured, []byte("null"))
	if !hasContent && !hasStructured {
		return "", fmt.Errorf("tool %q: invalid result: missing content", tool)
	}
	if hasStructured && structured[0] != '{' {
		return "", fmt.Errorf("tool %q: invalid structured content", tool)
	}
	parts := make([]string, 0, len(blocks))
	meaningful := false
	for _, rawBlock := range blocks {
		blockRaw := bytes.TrimSpace(rawBlock)
		if len(blockRaw) == 0 || blockRaw[0] != '{' {
			return "", fmt.Errorf("tool %q: invalid content", tool)
		}
		var b struct {
			Type     string          `json:"type"`
			Text     json.RawMessage `json:"text"`
			Data     json.RawMessage `json:"data"`
			MimeType json.RawMessage `json:"mimeType"`
			URI      json.RawMessage `json:"uri"`
			Name     json.RawMessage `json:"name"`
			Resource json.RawMessage `json:"resource"`
		}
		if err := json.Unmarshal(blockRaw, &b); err != nil || b.Type == "" {
			return "", fmt.Errorf("tool %q: invalid content", tool)
		}
		switch b.Type {
		case "text":
			text, ok := resultString(b.Text)
			if !ok {
				return "", fmt.Errorf("tool %q: invalid content", tool)
			}
			parts = append(parts, text)
			if strings.TrimSpace(text) != "" {
				meaningful = true
			}
		case "image", "audio":
			data, ok := resultString(b.Data)
			if !ok || data == "" {
				return "", fmt.Errorf("tool %q: invalid content", tool)
			}
			mime, ok := resultString(b.MimeType)
			if !ok || mime == "" {
				return "", fmt.Errorf("tool %q: invalid content", tool)
			}
			parts = append(parts, "["+b.Type+": "+mime+"]")
		case "resource":
			resourceRaw := bytes.TrimSpace(b.Resource)
			if len(resourceRaw) == 0 || resourceRaw[0] != '{' {
				return "", fmt.Errorf("tool %q: invalid content", tool)
			}
			var resource struct {
				URI      json.RawMessage `json:"uri"`
				Text     json.RawMessage `json:"text"`
				Blob     json.RawMessage `json:"blob"`
				MimeType json.RawMessage `json:"mimeType"`
			}
			if err := json.Unmarshal(resourceRaw, &resource); err != nil {
				return "", fmt.Errorf("tool %q: invalid content", tool)
			}
			uri, ok := resultString(resource.URI)
			if !ok || uri == "" {
				return "", fmt.Errorf("tool %q: invalid content", tool)
			}
			if len(bytes.TrimSpace(resource.MimeType)) > 0 {
				if _, ok := resultString(resource.MimeType); !ok {
					return "", fmt.Errorf("tool %q: invalid content", tool)
				}
			}
			textRaw := bytes.TrimSpace(resource.Text)
			blobRaw := bytes.TrimSpace(resource.Blob)
			hasText := len(textRaw) > 0
			hasBlob := len(blobRaw) > 0
			var text string
			if hasText {
				var ok bool
				text, ok = resultString(textRaw)
				if !ok {
					return "", fmt.Errorf("tool %q: invalid content", tool)
				}
			}
			if hasBlob {
				if _, ok := resultString(blobRaw); !ok {
					return "", fmt.Errorf("tool %q: invalid content", tool)
				}
			}
			if !hasText && !hasBlob {
				return "", fmt.Errorf("tool %q: invalid content", tool)
			}
			if hasText {
				parts = append(parts, text)
				if strings.TrimSpace(text) != "" {
					meaningful = true
				}
			} else {
				parts = append(parts, "[resource: "+uri+"]")
			}
		case "resource_link":
			uri, ok := resultString(b.URI)
			if !ok || uri == "" {
				return "", fmt.Errorf("tool %q: invalid content", tool)
			}
			if name, ok := resultString(b.Name); !ok || name == "" {
				return "", fmt.Errorf("tool %q: invalid content", tool)
			}
			parts = append(parts, "[resource_link: "+uri+"]")
		default:
			label := b.Type
			mime := bytes.TrimSpace(b.MimeType)
			if len(mime) > 0 && !bytes.Equal(mime, []byte("null")) {
				value, ok := resultString(mime)
				if !ok {
					return "", fmt.Errorf("tool %q: invalid content", tool)
				}
				if value != "" {
					label += ": " + value
				}
			}
			parts = append(parts, "["+label+"]")
		}
	}
	text := strings.Join(parts, "\n")
	if !meaningful && hasStructured {
		var buf bytes.Buffer
		if err := json.Compact(&buf, structured); err != nil {
			return "", fmt.Errorf("tool %q: invalid structured content", tool)
		}
		if strings.TrimSpace(text) == "" {
			text = buf.String()
		} else {
			text += "\n" + buf.String()
		}
	}
	if isError {
		msg := strings.TrimSpace(redact(text, token))
		if msg == "" {
			msg = "no error details"
		}
		return "", fmt.Errorf("tool %q failed: %s", tool, truncate(msg, maxErrorText))
	}
	return text, nil
}

func resultString(raw []byte) (string, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '"' {
		return "", false
	}
	var value string
	if err := json.Unmarshal(trimmed, &value); err != nil {
		return "", false
	}
	return value, true
}

func readBounded(r io.Reader, max int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, max+1))
	if err != nil {
		return nil, fmt.Errorf("read response: %w", err)
	}
	if int64(len(data)) > max {
		return nil, fmt.Errorf("response exceeds %d bytes", max)
	}
	return data, nil
}

func readSnippet(r io.Reader) []byte {
	data, _ := io.ReadAll(io.LimitReader(r, maxSnippet+maxTokenBytes))
	return data
}

func httpStatusError(status int, body []byte, token string) error {
	msg := strings.TrimSpace(strings.ToValidUTF8(redact(string(body), token), "?"))
	if msg == "" {
		return fmt.Errorf("HTTP status %d", status)
	}
	return fmt.Errorf("HTTP status %d: %s", status, truncate(msg, maxSnippet))
}

func truncate(s string, max int) string {
	if len(s) <= max {
		return s
	}
	cut := max
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + "…"
}

func visibleASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x21 || s[i] > 0x7e {
			return false
		}
	}
	return true
}

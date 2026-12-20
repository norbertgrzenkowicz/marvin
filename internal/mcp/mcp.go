// Package mcp implements a small MCP Streamable HTTP client.
package mcp

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"marvin/internal/cli"
)

const (
	protocolVersion = "2025-06-18"

	maxConfigBytes   = 1 << 20
	maxArgsBytes     = 256 << 10
	maxResponseBytes = 1 << 20
	maxErrorText     = 1024
	maxSnippet       = 256
	maxTokenBytes    = 8192

	requestTimeout = 60 * time.Second
	tokenTimeout   = 30 * time.Second
	tokenWaitDelay = 200 * time.Millisecond
)

// Tool is one exposed operation.
type Tool struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Computer    bool   `json:"computer"`
	ReadOnly    bool   `json:"readOnly"`
}

type config struct {
	Endpoints []endpointConfig `json:"endpoints"`
}

type endpointConfig struct {
	Name  string       `json:"name"`
	URL   string       `json:"url"`
	Token string       `json:"token"`
	Tools []toolConfig `json:"tools"`
}

type toolConfig struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Upstream    string `json:"upstream"`
	ReadOnly    bool   `json:"readOnly"`
	Computer    bool   `json:"computer"`
}

// Client is safe for concurrent use.
type Client struct {
	revision   string
	httpClient *http.Client
	tools      []Tool
	routes     map[string]route
	endpoints  []*endpoint
	opPath     string
}

type route struct {
	ep       *endpoint
	upstream string
	readOnly bool
}

// Load validates the JSON config at path; an empty path yields an empty client.
func Load(path string) (*Client, error) {
	c := &Client{
		httpClient: &http.Client{Timeout: requestTimeout, CheckRedirect: rejectRedirect},
		tools:      []Tool{},
		routes:     map[string]route{},
		opPath:     "op",
	}
	if path == "" {
		return c, nil
	}
	data, err := readFileBounded(path, maxConfigBytes)
	if err != nil {
		return nil, fmt.Errorf("mcp config: %w", err)
	}
	if trimmed := bytes.TrimSpace(data); len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, errors.New("mcp config: expected a JSON object")
	}
	var cfg config
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return nil, fmt.Errorf("mcp config: %w", err)
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return nil, errors.New("mcp config: trailing data")
	}
	c.revision = fmt.Sprintf("%x", sha256.Sum256(data))
	endpointNames := map[string]bool{}
	for i, ec := range cfg.Endpoints {
		if strings.TrimSpace(ec.Name) == "" {
			return nil, fmt.Errorf("mcp config: endpoint %d: name is required", i)
		}
		if endpointNames[ec.Name] {
			return nil, fmt.Errorf("mcp config: duplicate endpoint name %q", ec.Name)
		}
		endpointNames[ec.Name] = true
		rawURL, err := validateEndpointURL(ec.URL)
		if err != nil {
			return nil, fmt.Errorf("mcp config: endpoint %q: %w", ec.Name, err)
		}
		if ec.Token != "" {
			if err := validateTokenRef(ec.Token); err != nil {
				return nil, fmt.Errorf("mcp config: endpoint %q: %w", ec.Name, err)
			}
		}
		if len(ec.Tools) == 0 {
			return nil, fmt.Errorf("mcp config: endpoint %q: no tools configured", ec.Name)
		}
		ep := &endpoint{name: ec.Name, url: rawURL, tokenRef: ec.Token, client: c, sem: make(chan struct{}, 1)}
		c.endpoints = append(c.endpoints, ep)
		for j, tc := range ec.Tools {
			label := fmt.Sprintf("mcp config: endpoint %q: tool %d", ec.Name, j)
			if !toolNameRE.MatchString(tc.Name) {
				return nil, fmt.Errorf("%s: invalid tool name %q", label, tc.Name)
			}
			if _, exists := c.routes[tc.Name]; exists {
				return nil, fmt.Errorf("%s: duplicate tool name %q", label, tc.Name)
			}
			if strings.TrimSpace(tc.Description) == "" {
				return nil, fmt.Errorf("%s: description is required", label)
			}
			if !validUpstream(tc.Upstream) {
				return nil, fmt.Errorf("%s: upstream is required", label)
			}
			c.tools = append(c.tools, Tool{
				Name:        tc.Name,
				Description: tc.Description,
				Computer:    tc.Computer,
				ReadOnly:    tc.ReadOnly,
			})
			c.routes[tc.Name] = route{ep: ep, upstream: tc.Upstream, readOnly: tc.ReadOnly}
		}
	}
	return c, nil
}

var toolNameRE = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,128}$`)

func validateEndpointURL(raw string) (string, error) {
	if strings.TrimSpace(raw) == "" {
		return "", errors.New("url is required")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", errors.New("url is invalid")
	}
	if u.User != nil {
		return "", errors.New("url must not contain user info")
	}
	if u.Opaque != "" || u.Host == "" || u.Hostname() == "" {
		return "", errors.New("url must be absolute with a host")
	}
	if u.Fragment != "" {
		return "", errors.New("url must not contain a fragment")
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
	case "http":
		host := strings.ToLower(u.Hostname())
		ip := net.ParseIP(host)
		if host != "localhost" && !(ip != nil && ip.IsLoopback()) {
			return "", errors.New("http is only allowed for loopback hosts; use https")
		}
	default:
		return "", errors.New("url scheme must be https, or http for loopback hosts")
	}
	u.Scheme = strings.ToLower(u.Scheme)
	return u.String(), nil
}

func validateTokenRef(ref string) error {
	if !strings.HasPrefix(ref, "op://") || len(ref) <= len("op://") {
		return errors.New("token must be an op:// reference")
	}
	for i := 0; i < len(ref); i++ {
		if ref[i] <= ' ' || ref[i] > '~' {
			return errors.New("token must be an op:// reference")
		}
	}
	return nil
}

func validUpstream(name string) bool {
	if name == "" || len(name) > 256 || !utf8.ValidString(name) {
		return false
	}
	for _, r := range name {
		if unicode.IsSpace(r) || unicode.IsControl(r) || !unicode.IsPrint(r) {
			return false
		}
	}
	return true
}

func readFileBounded(path string, max int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if info, err := f.Stat(); err == nil && info.Mode().IsRegular() && info.Size() > max {
		return nil, fmt.Errorf("file too large (limit %d bytes)", max)
	}
	data, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > max {
		return nil, fmt.Errorf("file too large (limit %d bytes)", max)
	}
	return data, nil
}

func (c *Client) Revision() string { return c.revision }

// Tools returns configured tools in config order.
func (c *Client) Tools() []Tool {
	if c == nil {
		return []Tool{}
	}
	out := make([]Tool, len(c.tools))
	copy(out, c.tools)
	return out
}

// Call dispatches a configured tool and masks any resolved bearer token in
// the result and errors.
func (c *Client) Call(ctx context.Context, name string, args json.RawMessage) (string, error) {
	if c == nil {
		return "", errors.New("mcp: nil client")
	}
	r, ok := c.routes[name]
	if !ok {
		return "", fmt.Errorf("mcp: unknown tool %q", name)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	raw, err := normalizeArgs(args)
	if err != nil {
		return "", fmt.Errorf("mcp: tool %q: %w", name, err)
	}
	ep := r.ep
	token, err := c.resolveToken(ctx, ep.tokenRef)
	if err != nil {
		return "", fmt.Errorf("mcp: endpoint %q: %w", ep.name, err)
	}
	if err := ctx.Err(); err != nil {
		return "", fmt.Errorf("mcp: endpoint %q: %w", ep.name, err)
	}
	select {
	case ep.sem <- struct{}{}:
		defer func() { <-ep.sem }()
	case <-ctx.Done():
		return "", fmt.Errorf("mcp: endpoint %q: %w", ep.name, ctx.Err())
	}
	text, err := ep.call(ctx, token, name, r.upstream, r.readOnly, raw)
	if token != "" {
		text = redact(text, token)
		if err != nil {
			if strings.Contains(err.Error(), token) {
				err = errors.New(redact(err.Error(), token))
			}
		}
	}
	return text, err
}

func normalizeArgs(args json.RawMessage) (json.RawMessage, error) {
	trimmed := bytes.TrimSpace(args)
	if len(trimmed) > maxArgsBytes {
		return nil, fmt.Errorf("arguments exceed %d bytes", maxArgsBytes)
	}
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return json.RawMessage(`{}`), nil
	}
	if trimmed[0] != '{' || !json.Valid(trimmed) {
		return nil, errors.New("arguments must be a JSON object")
	}
	return json.RawMessage(trimmed), nil
}

func (c *Client) resolveToken(ctx context.Context, ref string) (string, error) {
	if ref == "" {
		return "", nil
	}
	ctx, cancel := context.WithTimeout(ctx, tokenTimeout)
	defer cancel()
	out := &tokenBuffer{limit: maxTokenBytes + 2}
	cmd := exec.CommandContext(ctx, c.opPath, "read", ref)
	cmd.Stdout = out
	cmd.Stderr = io.Discard
	cmd.WaitDelay = tokenWaitDelay
	err := cli.Run(ctx, cmd)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return "", fmt.Errorf("read 1Password reference: %w", ctxErr)
		}
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return "", fmt.Errorf("read 1Password reference: op read failed (exit %d)", exitErr.ExitCode())
		}
		return "", fmt.Errorf("read 1Password reference: %v", err)
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		return "", fmt.Errorf("read 1Password reference: %w", ctxErr)
	}
	if out.overflow {
		return "", errors.New("read 1Password reference: secret too large")
	}
	token := strings.TrimRight(out.buf.String(), "\r\n")
	if token == "" {
		return "", errors.New("read 1Password reference: empty secret")
	}
	if len(token) > maxTokenBytes {
		return "", errors.New("read 1Password reference: secret too large")
	}
	for i := 0; i < len(token); i++ {
		if token[i] < 0x21 || token[i] > 0x7e {
			return "", errors.New("read 1Password reference: secret contains invalid characters")
		}
	}
	return token, nil
}

type tokenBuffer struct {
	buf      bytes.Buffer
	limit    int
	overflow bool
}

func (b *tokenBuffer) Write(p []byte) (int, error) {
	if room := b.limit - b.buf.Len(); room > 0 {
		if len(p) <= room {
			b.buf.Write(p)
		} else {
			b.buf.Write(p[:room])
			b.overflow = true
		}
	} else if len(p) > 0 {
		b.overflow = true
	}
	return len(p), nil
}

func redact(s, secret string) string {
	if secret == "" {
		return s
	}
	return strings.ReplaceAll(s, secret, "[redacted]")
}

// Package desktop is a stdio MCP client for local desktop automation servers.
package desktop

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"unicode/utf8"
)

const (
	protocolVersion = "2025-06-18"

	maxConfigBytes = 1 << 20
	maxArgsBytes   = 256 << 10
	maxResultBytes = 1 << 20
	maxErrorText   = 1024

	maxConfigArgs  = 64
	maxConfigTools = 64
	maxArgBytes    = 4096
	maxArgDepth    = 64
)

var (
	toolNameRE = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,128}$`)
	errClosed  = errors.New("desktop client is closed")
)

// Tool is one desktop operation exposed to the assistant.
type Tool struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Computer    bool   `json:"computer"`
	ReadOnly    bool   `json:"readOnly"`
}

type config struct {
	Command string       `json:"command"`
	Args    []string     `json:"args"`
	Tools   []toolConfig `json:"tools"`
}

type toolConfig struct {
	Name        string          `json:"name"`
	Upstream    string          `json:"upstream"`
	Description string          `json:"description"`
	ReadOnly    bool            `json:"readOnly"`
	InputSchema json.RawMessage `json:"inputSchema"`
}

type route struct {
	upstream string
	schema   json.RawMessage
}

// Client is a configured desktop MCP server. It is safe for concurrent use;
// calls run one at a time against one lazily started child process. Waiting
// calls honor their context, and a child that died while idle is replaced
// before the next dispatch.
type Client struct {
	command string
	args    []string
	tools   []Tool
	routes  map[string]route

	gate   chan struct{}
	closed atomic.Bool
	sess   *session
}

func newClient() *Client {
	return &Client{
		tools:  []Tool{},
		routes: map[string]route{},
		gate:   make(chan struct{}, 1),
	}
}

// Load reads and validates the desktop config; an empty path is disabled and starts no process.
func Load(path string) (*Client, error) {
	if path == "" {
		return newClient(), nil
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("desktop config: %w", err)
	}
	if info.Size() > maxConfigBytes {
		return nil, fmt.Errorf("desktop config: file exceeds %d bytes", maxConfigBytes)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("desktop config: %w", err)
	}
	if len(data) > maxConfigBytes {
		return nil, fmt.Errorf("desktop config: file exceeds %d bytes", maxConfigBytes)
	}

	var cfg config
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return nil, fmt.Errorf("desktop config: %w", err)
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return nil, errors.New("desktop config: trailing data after JSON document")
	}

	c := newClient()
	if err := validCommand(cfg.Command); err != nil {
		return nil, fmt.Errorf("desktop config: command: %w", err)
	}
	if len(cfg.Args) > maxConfigArgs {
		return nil, fmt.Errorf("desktop config: too many args (max %d)", maxConfigArgs)
	}
	for i, a := range cfg.Args {
		if len(a) > maxArgBytes {
			return nil, fmt.Errorf("desktop config: args[%d] exceeds %d bytes", i, maxArgBytes)
		}
		if strings.IndexByte(a, 0) >= 0 {
			return nil, fmt.Errorf("desktop config: args[%d] contains NUL", i)
		}
	}
	if len(cfg.Tools) == 0 {
		return nil, errors.New("desktop config: tools must not be empty")
	}
	if len(cfg.Tools) > maxConfigTools {
		return nil, fmt.Errorf("desktop config: too many tools (max %d)", maxConfigTools)
	}
	seen := map[string]bool{}
	for i, tc := range cfg.Tools {
		where := fmt.Sprintf("tools[%d]", i)
		if !toolNameRE.MatchString(tc.Name) {
			return nil, fmt.Errorf("desktop config: %s: invalid name %q", where, tc.Name)
		}
		if seen[tc.Name] {
			return nil, fmt.Errorf("desktop config: %s: duplicate name %q", where, tc.Name)
		}
		seen[tc.Name] = true
		if !toolNameRE.MatchString(tc.Upstream) {
			return nil, fmt.Errorf("desktop config: %s (%s): invalid upstream %q", where, tc.Name, tc.Upstream)
		}
		if strings.TrimSpace(tc.Description) == "" {
			return nil, fmt.Errorf("desktop config: %s (%s): description is required", where, tc.Name)
		}
		schema := bytes.TrimSpace(tc.InputSchema)
		if len(schema) == 0 || bytes.Equal(schema, []byte("null")) {
			schema = nil
		} else {
			if schema[0] != '{' {
				return nil, fmt.Errorf("desktop config: %s (%s): inputSchema must be a JSON object", where, tc.Name)
			}
			var probe map[string]any
			if err := json.Unmarshal(schema, &probe); err != nil {
				return nil, fmt.Errorf("desktop config: %s (%s): inputSchema: %v", where, tc.Name, err)
			}
			schema = append(json.RawMessage(nil), schema...)
		}
		c.tools = append(c.tools, Tool{
			Name:        tc.Name,
			Description: tc.Description,
			Computer:    true,
			ReadOnly:    tc.ReadOnly,
		})
		c.routes[tc.Name] = route{upstream: tc.Upstream, schema: schema}
	}
	c.command = cfg.Command
	c.args = append([]string(nil), cfg.Args...)
	return c, nil
}

func validCommand(command string) error {
	if command == "" {
		return errors.New("is required")
	}
	if !utf8.ValidString(command) {
		return errors.New("must be valid UTF-8")
	}
	if strings.TrimSpace(command) != command {
		return errors.New("must not have leading or trailing whitespace")
	}
	for _, r := range command {
		if r == 0 || r == '\n' || r == '\r' {
			return errors.New("contains a forbidden character")
		}
	}
	return nil
}

// Tools returns the configured tools in config order with Computer always true.
func (c *Client) Tools() []Tool {
	out := make([]Tool, len(c.tools))
	copy(out, c.tools)
	return out
}

// InputSchema returns the configured planner argument schema, or nil.
func (c *Client) InputSchema(name string) json.RawMessage {
	r, ok := c.routes[name]
	if !ok || r.schema == nil {
		return nil
	}
	return append(json.RawMessage(nil), r.schema...)
}

// Call invokes one configured tool and returns text evidence only.
func (c *Client) Call(ctx context.Context, name string, args json.RawMessage) (string, error) {
	if c.closed.Load() {
		return "", errClosed
	}
	r, ok := c.routes[name]
	if !ok {
		return "", fmt.Errorf("desktop tool %q is not configured", name)
	}
	obj, err := parseArgs(args, r.schema)
	if err != nil {
		return "", fmt.Errorf("desktop tool %q: %w", name, err)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return "", fmt.Errorf("desktop tool %q: %w", name, err)
	}
	select {
	case c.gate <- struct{}{}:
	case <-ctx.Done():
		return "", fmt.Errorf("desktop tool %q: %w", name, ctx.Err())
	}
	defer func() { <-c.gate }()

	if c.closed.Load() {
		return "", errClosed
	}
	if err := ctx.Err(); err != nil {
		return "", fmt.Errorf("desktop tool %q: %w", name, err)
	}
	if c.sess != nil && c.sess.dead() {
		c.sess.stop()
		c.sess = nil
	}
	if c.sess == nil {
		s, err := startSession(ctx, c.command, c.args)
		if err != nil {
			return "", fmt.Errorf("desktop tool %q: %w", name, err)
		}
		c.sess = s
	}
	text, keep, err := c.sess.callTool(ctx, r.upstream, obj)
	if !keep {
		c.sess.stop()
		c.sess = nil
	}
	if err != nil {
		return "", fmt.Errorf("desktop tool %q: %w", name, err)
	}
	return text, nil
}

// Close stops the child process; later calls fail.
func (c *Client) Close() error {
	c.gate <- struct{}{}
	defer func() { <-c.gate }()
	c.closed.Store(true)
	if c.sess != nil {
		c.sess.stop()
		c.sess = nil
	}
	return nil
}

func parseArgs(raw json.RawMessage, schema json.RawMessage) (map[string]any, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		trimmed = []byte("{}")
	}
	if len(trimmed) > maxArgsBytes {
		return nil, fmt.Errorf("arguments exceed %d bytes", maxArgsBytes)
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, fmt.Errorf("arguments: invalid JSON: %v", err)
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return nil, errors.New("arguments: trailing data after JSON value")
	}
	obj, ok := v.(map[string]any)
	if !ok || obj == nil {
		return nil, errors.New("arguments must be a JSON object")
	}
	if schema != nil {
		if err := validateSchema(schema, obj, "arguments", 0); err != nil {
			return nil, err
		}
	}
	return obj, nil
}

func validateSchema(raw json.RawMessage, v any, path string, depth int) error {
	if depth > maxArgDepth {
		return fmt.Errorf("%s: nesting exceeds %d levels", path, maxArgDepth)
	}
	var schema any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&schema); err != nil {
		return fmt.Errorf("inputSchema: %v", err)
	}
	return validateValue(schema, v, path, depth)
}

func validateValue(schema, v any, path string, depth int) error {
	if depth > maxArgDepth {
		return fmt.Errorf("%s: nesting exceeds %d levels", path, maxArgDepth)
	}
	switch s := schema.(type) {
	case bool:
		if !s {
			return fmt.Errorf("%s: is not allowed", path)
		}
		return nil
	case map[string]any:
		if t, ok := s["type"]; ok {
			if err := checkType(t, v, path); err != nil {
				return err
			}
		}
		if enum, ok := s["enum"].([]any); ok {
			found := false
			for _, want := range enum {
				if jsonEqual(want, v) {
					found = true
					break
				}
			}
			if !found {
				return fmt.Errorf("%s: is not one of the allowed values", path)
			}
		}
		switch val := v.(type) {
		case map[string]any:
			if req, ok := s["required"].([]any); ok {
				for _, r := range req {
					key, ok := r.(string)
					if !ok {
						continue
					}
					if _, present := val[key]; !present {
						return fmt.Errorf("%s.%s: is required", path, key)
					}
				}
			}
			props, _ := s["properties"].(map[string]any)
			if props != nil {
				for key, sub := range props {
					if field, present := val[key]; present {
						if err := validateValue(sub, field, path+"."+key, depth+1); err != nil {
							return err
						}
					}
				}
			}
			if add, ok := s["additionalProperties"]; ok {
				for key, field := range val {
					if _, known := props[key]; known {
						continue
					}
					switch a := add.(type) {
					case bool:
						if !a {
							return fmt.Errorf("%s.%s: unknown argument", path, key)
						}
					case map[string]any:
						if err := validateValue(a, field, path+"."+key, depth+1); err != nil {
							return err
						}
					}
				}
			}
		case []any:
			if items, ok := s["items"]; ok {
				for i, item := range val {
					if err := validateValue(items, item, fmt.Sprintf("%s[%d]", path, i), depth+1); err != nil {
						return err
					}
				}
			}
			if n, ok := schemaInt(s["maxItems"]); ok && len(val) > n {
				return fmt.Errorf("%s: has more than %d items", path, n)
			}
			if n, ok := schemaInt(s["minItems"]); ok && len(val) < n {
				return fmt.Errorf("%s: has fewer than %d items", path, n)
			}
		case string:
			if n, ok := schemaInt(s["maxLength"]); ok && utf8.RuneCountInString(val) > n {
				return fmt.Errorf("%s: exceeds maxLength %d", path, n)
			}
			if n, ok := schemaInt(s["minLength"]); ok && utf8.RuneCountInString(val) < n {
				return fmt.Errorf("%s: is shorter than minLength %d", path, n)
			}
		case json.Number:
			if f, err := val.Float64(); err == nil {
				if min, ok := schemaFloat(s["minimum"]); ok && f < min {
					return fmt.Errorf("%s: is less than minimum %v", path, min)
				}
				if max, ok := schemaFloat(s["maximum"]); ok && f > max {
					return fmt.Errorf("%s: is greater than maximum %v", path, max)
				}
			}
		}
	}
	return nil
}

func checkType(t, v any, path string) error {
	switch tt := t.(type) {
	case string:
		if !typeMatches(tt, v) {
			return fmt.Errorf("%s: expected %s", path, tt)
		}
	case []any:
		for _, one := range tt {
			if s, ok := one.(string); ok && typeMatches(s, v) {
				return nil
			}
		}
		names := make([]string, 0, len(tt))
		for _, one := range tt {
			if s, ok := one.(string); ok {
				names = append(names, s)
			}
		}
		if len(names) > 0 {
			return fmt.Errorf("%s: expected one of %s", path, strings.Join(names, ", "))
		}
	}
	return nil
}

func typeMatches(name string, v any) bool {
	switch name {
	case "object":
		_, ok := v.(map[string]any)
		return ok
	case "array":
		_, ok := v.([]any)
		return ok
	case "string":
		_, ok := v.(string)
		return ok
	case "boolean":
		_, ok := v.(bool)
		return ok
	case "null":
		return v == nil
	case "number":
		_, ok := v.(json.Number)
		return ok
	case "integer":
		n, ok := v.(json.Number)
		if !ok {
			return false
		}
		if i, err := strconv.ParseInt(string(n), 10, 64); err == nil {
			return i >= math.MinInt64
		}
		f, err := n.Float64()
		return err == nil && !math.IsInf(f, 0) && math.Trunc(f) == f
	default:
		return true
	}
}

func schemaInt(v any) (int, bool) {
	n, ok := v.(json.Number)
	if !ok {
		return 0, false
	}
	i, err := strconv.Atoi(string(n))
	if err != nil {
		return 0, false
	}
	return i, true
}

func schemaFloat(v any) (float64, bool) {
	n, ok := v.(json.Number)
	if !ok {
		return 0, false
	}
	f, err := n.Float64()
	if err != nil {
		return 0, false
	}
	return f, true
}

func jsonEqual(a, b any) bool {
	ab, err1 := json.Marshal(a)
	bb, err2 := json.Marshal(b)
	return err1 == nil && err2 == nil && bytes.Equal(ab, bb)
}

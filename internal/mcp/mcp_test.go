package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

const testToken = "s3cr3t-token-value"

type seenRequest struct {
	method  string
	accept  string
	ctype   string
	auth    string
	session string
	proto   string
	raw     []byte
}

type testServer struct {
	t          *testing.T
	mode       string
	token      string
	stateless  bool
	initResult json.RawMessage
	callResult json.RawMessage
	callHook   func(s *testServer, w http.ResponseWriter, r *http.Request, id int64)
	initHook   func(s *testServer, w http.ResponseWriter, r *http.Request, id int64)
	expireNext bool
	expireAll  bool

	mu                sync.Mutex
	seq               int
	sessions          map[string]bool
	seen              []seenRequest
	initCount         int
	notificationCount int
	callCount         int
}

func newTestServer(t *testing.T, mode string) (*testServer, *httptest.Server) {
	t.Helper()
	ts := &testServer{t: t, mode: mode, sessions: map[string]bool{}}
	srv := httptest.NewServer(ts)
	t.Cleanup(srv.Close)
	return ts, srv
}

func (s *testServer) snapshot() []seenRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]seenRequest(nil), s.seen...)
}

func (s *testServer) counts() (inits, notifications, calls int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.initCount, s.notificationCount, s.callCount
}

func (s *testServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 4<<20))
	if err != nil {
		http.Error(w, "bad body", http.StatusBadRequest)
		return
	}
	rec := seenRequest{
		accept:  r.Header.Get("Accept"),
		ctype:   r.Header.Get("Content-Type"),
		auth:    r.Header.Get("Authorization"),
		session: r.Header.Get("Mcp-Session-Id"),
		proto:   r.Header.Get("MCP-Protocol-Version"),
		raw:     raw,
	}
	if !strings.Contains(rec.accept, "application/json") || !strings.Contains(rec.accept, "text/event-stream") {
		http.Error(w, "Accept must list application/json and text/event-stream", http.StatusNotAcceptable)
		return
	}
	var msg struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Method  string          `json:"method"`
		Params  json.RawMessage `json:"params"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil || msg.JSONRPC != "2.0" {
		http.Error(w, "bad jsonrpc", http.StatusBadRequest)
		return
	}
	rec.method = msg.Method
	s.mu.Lock()
	s.seen = append(s.seen, rec)
	token := s.token
	s.mu.Unlock()
	if token != "" && rec.auth != "Bearer "+token {
		writeJSON(w, http.StatusUnauthorized, []byte(`{"error":"unauthorized"}`))
		return
	}
	var id int64
	json.Unmarshal(msg.ID, &id)
	switch msg.Method {
	case "initialize":
		s.handleInitialize(w, r, id, msg.Params, rec)
	case "notifications/initialized":
		s.handleInitialized(w, rec)
	case "tools/call":
		s.handleCall(w, r, id, msg.Params, rec)
	default:
		writeJSON(w, http.StatusOK, encodeError(id, -32601, "method not found"))
	}
}

func (s *testServer) handleInitialize(w http.ResponseWriter, r *http.Request, id int64, params json.RawMessage, rec seenRequest) {
	if rec.session != "" || rec.proto != "" {
		http.Error(w, "initialize must not send session or protocol headers", http.StatusBadRequest)
		return
	}
	var p struct {
		ProtocolVersion string         `json:"protocolVersion"`
		Capabilities    map[string]any `json:"capabilities"`
		ClientInfo      struct {
			Name    string `json:"name"`
			Version string `json:"version"`
		} `json:"clientInfo"`
	}
	if err := json.Unmarshal(params, &p); err != nil || p.ProtocolVersion != "2025-06-18" || p.Capabilities == nil || p.ClientInfo.Name == "" || p.ClientInfo.Version == "" {
		http.Error(w, "bad initialize params", http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	s.initCount++
	hook := s.initHook
	result := s.initResult
	var session string
	if !s.stateless {
		s.seq++
		session = fmt.Sprintf("sess-%d", s.seq)
		s.sessions[session] = true
	}
	s.mu.Unlock()
	if session != "" {
		w.Header().Set("Mcp-Session-Id", session)
	}
	if hook != nil {
		hook(s, w, r, id)
		return
	}
	if result == nil {
		result = json.RawMessage(`{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"test","version":"1.0"}}`)
	}
	s.respond(w, id, result)
}

func (s *testServer) handleInitialized(w http.ResponseWriter, rec seenRequest) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if rec.proto != "2025-06-18" {
		http.Error(w, "missing protocol header", http.StatusBadRequest)
		return
	}
	if !s.stateless {
		if rec.session == "" {
			http.Error(w, "missing session", http.StatusBadRequest)
			return
		}
		if !s.sessions[rec.session] {
			http.Error(w, "session expired", http.StatusNotFound)
			return
		}
	}
	s.notificationCount++
	w.WriteHeader(http.StatusAccepted)
}

func (s *testServer) handleCall(w http.ResponseWriter, r *http.Request, id int64, params json.RawMessage, rec seenRequest) {
	var p struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	}
	if err := json.Unmarshal(params, &p); err != nil || p.Name == "" {
		writeJSON(w, http.StatusOK, encodeError(id, -32602, "invalid params"))
		return
	}
	s.mu.Lock()
	s.callCount++
	hook := s.callHook
	result := s.callResult
	if s.expireNext || s.expireAll {
		s.expireNext = false
		s.sessions = map[string]bool{}
		s.mu.Unlock()
		http.Error(w, "session expired", http.StatusNotFound)
		return
	}
	if rec.proto != "2025-06-18" {
		s.mu.Unlock()
		http.Error(w, "missing protocol header", http.StatusBadRequest)
		return
	}
	if !s.stateless {
		if rec.session == "" {
			s.mu.Unlock()
			http.Error(w, "missing session", http.StatusBadRequest)
			return
		}
		if !s.sessions[rec.session] {
			s.mu.Unlock()
			http.Error(w, "unknown session", http.StatusNotFound)
			return
		}
	}
	s.mu.Unlock()
	if hook != nil {
		hook(s, w, r, id)
		return
	}
	if result == nil {
		result = json.RawMessage(`{"content":[{"type":"text","text":"ok"}]}`)
	}
	s.respond(w, id, result)
}

func (s *testServer) respond(w http.ResponseWriter, id int64, result json.RawMessage) {
	if s.mode == "sse" {
		head := `{"jsonrpc":"2.0",`
		tail := fmt.Sprintf(`"id":%d,"result":%s}`, id, result)
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		fmt.Fprint(w, ": keepalive\n\n")
		fmt.Fprint(w, "event: ping\ndata: not-json\n\n")
		fmt.Fprint(w, "data:\n\n")
		fmt.Fprintf(w, "event: message\ndata: %s\ndata: %s\n\n", head, tail)
		return
	}
	writeJSON(w, http.StatusOK, encodeResult(id, result))
}

func encodeResult(id int64, result json.RawMessage) []byte {
	return []byte(fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"result":%s}`, id, result))
}

func encodeError(id int64, code int, message string) []byte {
	b, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"error":   map[string]any{"code": code, "message": message},
	})
	return b
}

func writeJSON(w http.ResponseWriter, status int, body []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	w.Write(body)
}

func writeFile(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "mcp.json")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func writeConfig(t *testing.T, cfg config) string {
	t.Helper()
	data, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return writeFile(t, string(data))
}

func endpointJSON(name, url, token string, tools ...string) string {
	toolList := "[]"
	if len(tools) > 0 {
		toolList = "[" + strings.Join(tools, ",") + "]"
	}
	tokenField := ""
	if token != "" {
		b, _ := json.Marshal(token)
		tokenField = `,"token":` + string(b)
	}
	return fmt.Sprintf(`{"name":%q,"url":%q%s,"tools":%s}`, name, url, tokenField, toolList)
}

func validToolJSON() string {
	return `{"name":"search","description":"Search notes","upstream":"search_notes","readOnly":true,"computer":false}`
}

func loadForServer(t *testing.T, srv *httptest.Server, token, upstream string) *Client {
	t.Helper()
	cfg := config{Endpoints: []endpointConfig{{
		Name:  "test",
		URL:   srv.URL + "/mcp",
		Token: token,
		Tools: []toolConfig{{Name: "echo", Description: "Echo tool", Upstream: upstream, ReadOnly: true}},
	}}}
	c, err := Load(writeConfig(t, cfg))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	return c
}

func TestLoad(t *testing.T) {
	t.Run("empty path", func(t *testing.T) {
		c, err := Load("")
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if got := len(c.Tools()); got != 0 {
			t.Fatalf("Tools len = %d, want 0", got)
		}
		if _, err := c.Call(context.Background(), "missing", nil); err == nil || !strings.Contains(err.Error(), "unknown tool") {
			t.Fatalf("Call err = %v, want unknown tool", err)
		}
	})

	t.Run("empty config", func(t *testing.T) {
		c, err := Load(writeFile(t, `{}`))
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if len(c.Tools()) != 0 {
			t.Fatalf("Tools = %v, want empty", c.Tools())
		}
	})

	t.Run("tools and flags", func(t *testing.T) {
		path := writeFile(t, `{"endpoints":[`+endpointJSON("local", "http://127.0.0.1:4321/mcp", "op://vault/item/field",
			`{"name":"search","description":"Search notes","upstream":"search_notes","readOnly":true,"computer":false}`,
			`{"name":"click","description":"Click screen","upstream":"computer_click","readOnly":false,"computer":true}`,
		)+`]}`)
		c, err := Load(path)
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		want := []Tool{
			{Name: "search", Description: "Search notes", Computer: false, ReadOnly: true},
			{Name: "click", Description: "Click screen", Computer: true, ReadOnly: false},
		}
		got := c.Tools()
		if len(got) != len(want) {
			t.Fatalf("Tools = %+v, want %+v", got, want)
		}
		for i := range want {
			if got[i] != want[i] {
				t.Errorf("Tools[%d] = %+v, want %+v", i, got[i], want[i])
			}
		}
		raw, err := json.Marshal(got[0])
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]any
		if err := json.Unmarshal(raw, &fields); err != nil {
			t.Fatal(err)
		}
		if len(fields) != 4 || fields["name"] != "search" || fields["description"] != "Search notes" || fields["computer"] != false || fields["readOnly"] != true {
			t.Fatalf("Tool JSON = %s, want lower camel keys name, description, computer, readOnly", raw)
		}
		got[0].Name = "mutated"
		if c.Tools()[0].Name != "search" {
			t.Fatal("Tools must return a copy")
		}
		if _, err := c.Call(context.Background(), "missing", nil); err == nil || !strings.Contains(err.Error(), `unknown tool "missing"`) {
			t.Fatalf("Call err = %v, want unknown tool", err)
		}
	})

	t.Run("example config loads", func(t *testing.T) {
		c, err := Load("config.example.json")
		if err != nil {
			t.Fatalf("Load example: %v", err)
		}
		if len(c.Tools()) == 0 {
			t.Fatal("example config exposes no tools")
		}
	})

	for _, rawURL := range []string{
		"http://127.0.0.1:3000/mcp",
		"http://localhost:3000/mcp",
		"http://[::1]:3000/mcp",
		"https://box.tail1234.ts.net/mcp",
		"https://example.com/mcp",
	} {
		t.Run("accepts "+rawURL, func(t *testing.T) {
			path := writeFile(t, `{"endpoints":[`+endpointJSON("e", rawURL, "", validToolJSON())+`]}`)
			if _, err := Load(path); err != nil {
				t.Fatalf("Load(%s): %v", rawURL, err)
			}
		})
	}
}

func TestLoadRejects(t *testing.T) {
	baseTool := func() string {
		return `{"name":"t","description":"d","upstream":"u"}`
	}
	cases := []struct {
		name   string
		cfg    string
		want   string
		forbid string
	}{
		{"syntax", `{`, "mcp config", ""},
		{"root not object", `null`, "JSON object", ""},
		{"unknown field", `{"endpoints":[],"extra":1}`, "unknown field", ""},
		{"trailing data", `{} {}`, "trailing", ""},
		{"plaintext token", `{"endpoints":[` + endpointJSON("e", "https://example.com/mcp", "plain-secret-value", baseTool()) + `]}`, "op://", "plain-secret-value"},
		{"empty op ref", `{"endpoints":[` + endpointJSON("e", "https://example.com/mcp", "op://", baseTool()) + `]}`, "op://", ""},
		{"remote http", `{"endpoints":[` + endpointJSON("e", "http://example.com/mcp", "", baseTool()) + `]}`, "loopback", ""},
		{"private http", `{"endpoints":[` + endpointJSON("e", "http://10.1.2.3/mcp", "", baseTool()) + `]}`, "loopback", ""},
		{"bad scheme", `{"endpoints":[` + endpointJSON("e", "ftp://127.0.0.1/mcp", "", baseTool()) + `]}`, "scheme", ""},
		{"userinfo", `{"endpoints":[` + endpointJSON("e", "https://user:pass@example.com/mcp", "", baseTool()) + `]}`, "user info", "pass"},
		{"no host", `{"endpoints":[` + endpointJSON("e", "https:///mcp", "", baseTool()) + `]}`, "host", ""},
		{"duplicate tool", `{"endpoints":[` + endpointJSON("e", "https://example.com/mcp", "", baseTool()) + `,` + endpointJSON("f", "https://example.com/mcp", "", baseTool()) + `]}`, "duplicate", ""},
		{"duplicate endpoint", `{"endpoints":[` + endpointJSON("e", "https://example.com/mcp", "", baseTool()) + `,` + endpointJSON("e", "https://example.com/mcp", "", baseTool()) + `]}`, "duplicate", ""},
		{"missing endpoint name", `{"endpoints":[` + endpointJSON("", "https://example.com/mcp", "", baseTool()) + `]}`, "name is required", ""},
		{"missing url", `{"endpoints":[` + endpointJSON("e", "", "", baseTool()) + `]}`, "url is required", ""},
		{"no tools", `{"endpoints":[` + endpointJSON("e", "https://example.com/mcp", "") + `]}`, "no tools", ""},
		{"missing description", `{"endpoints":[` + endpointJSON("e", "https://example.com/mcp", "", `{"name":"t","upstream":"u"}`) + `]}`, "description is required", ""},
		{"missing upstream", `{"endpoints":[` + endpointJSON("e", "https://example.com/mcp", "", `{"name":"t","description":"d"}`) + `]}`, "upstream is required", ""},
		{"bad tool name", `{"endpoints":[` + endpointJSON("e", "https://example.com/mcp", "", `{"name":"has space","description":"d","upstream":"u"}`) + `]}`, "invalid tool name", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Load(writeFile(t, tc.cfg))
			if err == nil {
				t.Fatal("Load succeeded, want error")
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %q, want substring %q", err, tc.want)
			}
			if tc.forbid != "" && strings.Contains(err.Error(), tc.forbid) {
				t.Fatalf("err = %q leaks %q", err, tc.forbid)
			}
		})
	}

	t.Run("file too large", func(t *testing.T) {
		big := `{"endpoints":[]}` + strings.Repeat(" ", maxConfigBytes)
		if _, err := Load(writeFile(t, big)); err == nil || !strings.Contains(err.Error(), "too large") {
			t.Fatalf("err = %v, want too large", err)
		}
	})

	t.Run("missing file", func(t *testing.T) {
		if _, err := Load(filepath.Join(t.TempDir(), "absent.json")); err == nil {
			t.Fatal("Load succeeded, want error")
		}
	})
}

func TestCallJSONHandshake(t *testing.T) {
	ts, srv := newTestServer(t, "json")
	c := loadForServer(t, srv, "", "echo_upstream")

	out, err := c.Call(context.Background(), "echo", json.RawMessage(`{"text":"hi"}`))
	if err != nil {
		t.Fatalf("Call: %v", err)
	}
	if out != "ok" {
		t.Fatalf("Call = %q, want ok", out)
	}
	seen := ts.snapshot()
	if len(seen) != 3 {
		t.Fatalf("server saw %d requests, want 3", len(seen))
	}
	for i, r := range seen {
		if r.ctype != "application/json" {
			t.Errorf("request %d Content-Type = %q", i, r.ctype)
		}
		if !strings.Contains(r.accept, "application/json") || !strings.Contains(r.accept, "text/event-stream") {
			t.Errorf("request %d Accept = %q", i, r.accept)
		}
		if r.auth != "" {
			t.Errorf("request %d sent unexpected Authorization", i)
		}
	}
	if seen[0].method != "initialize" || seen[0].session != "" || seen[0].proto != "" {
		t.Errorf("initialize request = %+v", seen[0])
	}
	var initBody struct {
		JSONRPC string `json:"jsonrpc"`
		ID      int64  `json:"id"`
		Method  string `json:"method"`
		Params  struct {
			ProtocolVersion string         `json:"protocolVersion"`
			Capabilities    map[string]any `json:"capabilities"`
			ClientInfo      struct {
				Name    string `json:"name"`
				Version string `json:"version"`
			} `json:"clientInfo"`
		} `json:"params"`
	}
	if err := json.Unmarshal(seen[0].raw, &initBody); err != nil {
		t.Fatal(err)
	}
	if initBody.JSONRPC != "2.0" || initBody.ID != 1 || initBody.Method != "initialize" ||
		initBody.Params.ProtocolVersion != "2025-06-18" || initBody.Params.Capabilities == nil ||
		len(initBody.Params.Capabilities) != 0 || initBody.Params.ClientInfo.Name != "marvin" || initBody.Params.ClientInfo.Version == "" {
		t.Errorf("initialize body = %s", seen[0].raw)
	}

	if seen[1].method != "notifications/initialized" || seen[1].session != "sess-1" || seen[1].proto != "2025-06-18" {
		t.Errorf("notification request = %+v body=%s", seen[1], seen[1].raw)
	}
	var notif struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Method  string          `json:"method"`
	}
	if err := json.Unmarshal(seen[1].raw, &notif); err != nil {
		t.Fatal(err)
	}
	if notif.JSONRPC != "2.0" || notif.Method != "notifications/initialized" || len(notif.ID) != 0 {
		t.Errorf("notification body = %s", seen[1].raw)
	}

	var call struct {
		ID     int64  `json:"id"`
		Method string `json:"method"`
		Params struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		} `json:"params"`
	}
	if err := json.Unmarshal(seen[2].raw, &call); err != nil {
		t.Fatal(err)
	}
	if call.ID != 2 || call.Method != "tools/call" || call.Params.Name != "echo_upstream" || string(call.Params.Arguments) != `{"text":"hi"}` {
		t.Errorf("tools/call body = %s", seen[2].raw)
	}
	if seen[2].session != "sess-1" || seen[2].proto != "2025-06-18" {
		t.Errorf("tools/call headers = session %q proto %q", seen[2].session, seen[2].proto)
	}

	out, err = c.Call(context.Background(), "echo", nil)
	if err != nil || out != "ok" {
		t.Fatalf("second Call = %q, %v", out, err)
	}
	seen = ts.snapshot()
	if len(seen) != 4 {
		t.Fatalf("server saw %d requests after second Call, want 4", len(seen))
	}
	inits, notifications, calls := ts.counts()
	if inits != 1 || notifications != 1 || calls != 2 {
		t.Fatalf("counts = init %d, notif %d, call %d; want 1, 1, 2", inits, notifications, calls)
	}
	var second struct {
		ID     int64 `json:"id"`
		Params struct {
			Arguments map[string]any `json:"arguments"`
		} `json:"params"`
	}
	if err := json.Unmarshal(seen[3].raw, &second); err != nil {
		t.Fatal(err)
	}
	if second.ID != 3 || second.Params.Arguments == nil || len(second.Params.Arguments) != 0 {
		t.Errorf("second tools/call = %s, want id 3 and empty object arguments", seen[3].raw)
	}
}

func TestStatelessServer(t *testing.T) {
	ts, srv := newTestServer(t, "json")
	ts.stateless = true
	c := loadForServer(t, srv, "", "echo_upstream")
	if out, err := c.Call(context.Background(), "echo", nil); err != nil || out != "ok" {
		t.Fatalf("Call = %q, %v", out, err)
	}
	for i, r := range ts.snapshot() {
		if r.session != "" {
			t.Errorf("request %d sent session header %q to stateless server", i, r.session)
		}
	}
}

func TestCallSSE(t *testing.T) {
	ts, srv := newTestServer(t, "sse")
	ts.callResult = json.RawMessage(`{"content":[{"type":"text","text":"line one"},{"type":"text","text":"line two"},{"type":"image","data":"AAAA","mimeType":"image/png"},{"type":"resource","resource":{"uri":"file:///a","text":"file text"}},{"type":"resource_link","uri":"https://example.com/x","name":"X"}]}`)
	c := loadForServer(t, srv, "", "echo_upstream")

	out, err := c.Call(context.Background(), "echo", json.RawMessage(`{"q":1}`))
	if err != nil {
		t.Fatalf("Call: %v", err)
	}
	want := "line one\nline two\n[image: image/png]\nfile text\n[resource_link: https://example.com/x]"
	if out != want {
		t.Fatalf("Call = %q, want %q", out, want)
	}
	inits, notifications, calls := ts.counts()
	if inits != 1 || notifications != 1 || calls != 1 {
		t.Fatalf("counts = init %d, notif %d, call %d; want 1, 1, 1", inits, notifications, calls)
	}

	ts.callResult = json.RawMessage(`{"structuredContent":{"a":1,"b":"x"}}`)
	out, err = c.Call(context.Background(), "echo", nil)
	if err != nil {
		t.Fatalf("structured Call: %v", err)
	}
	if out != `{"a":1,"b":"x"}` {
		t.Fatalf("structured Call = %q, want compact JSON", out)
	}
}

func TestStructuredContentWithEmptyContent(t *testing.T) {
	ts, srv := newTestServer(t, "json")
	ts.callResult = json.RawMessage(`{"content":[],"structuredContent":{"a":1,"b":"x"}}`)
	c := loadForServer(t, srv, "", "echo_upstream")
	out, err := c.Call(context.Background(), "echo", nil)
	if err != nil {
		t.Fatalf("Call: %v", err)
	}
	if out != `{"a":1,"b":"x"}` {
		t.Fatalf("Call = %q, want compact structuredContent", out)
	}
}

func TestFormatToolResultValidation(t *testing.T) {
	cases := []struct {
		name    string
		raw     string
		want    string
		wantErr string
	}{
		{
			name:    "rejects null content block",
			raw:     `{"content":[null]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects non-object content block",
			raw:     `{"content":[1]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects non-array content",
			raw:     `{"content":{}}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects null content",
			raw:     `{"content":null,"structuredContent":{"a":1}}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects content block without type",
			raw:     `{"content":[{}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects null isError",
			raw:     `{"content":[{"type":"text","text":"ok"}],"isError":null}`,
			wantErr: "isError",
		},
		{
			name:    "rejects string isError",
			raw:     `{"content":[{"type":"text","text":"ok"}],"isError":"true"}`,
			wantErr: "isError",
		},
		{
			name: "keeps structured content beside image",
			raw:  `{"content":[{"type":"image","data":"AAAA","mimeType":"image/png"}],"structuredContent":{"a":1,"b":"x"}}`,
			want: "[image: image/png]\n{\"a\":1,\"b\":\"x\"}",
		},
		{
			name: "text content remains primary over structured content",
			raw:  `{"content":[{"type":"text","text":"hello"}],"structuredContent":{"a":1}}`,
			want: "hello",
		},
		{
			name: "explicit false isError is accepted",
			raw:  `{"content":[{"type":"text","text":"ok"}],"isError":false}`,
			want: "ok",
		},
		{
			name:    "rejects resource without resource object",
			raw:     `{"content":[{"type":"resource"}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects resource without uri",
			raw:     `{"content":[{"type":"resource","resource":{"text":"ok"}}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects resource with null uri",
			raw:     `{"content":[{"type":"resource","resource":{"uri":null,"text":"ok"}}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects resource without text or blob",
			raw:     `{"content":[{"type":"resource","resource":{"uri":"file:///x"}}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects image without data",
			raw:     `{"content":[{"type":"image","mimeType":"image/jpeg"}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects image with wrong data type",
			raw:     `{"content":[{"type":"image","data":1,"mimeType":"image/png"}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects audio without mimeType",
			raw:     `{"content":[{"type":"audio","data":"AQ=="}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects resource link without uri",
			raw:     `{"content":[{"type":"resource_link","name":"Current"}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects resource link without name",
			raw:     `{"content":[{"type":"resource_link","uri":"https://example.test/x"}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects missing text beside valid text",
			raw:     `{"content":[{"type":"text"},{"type":"text","text":"ok"}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects null text beside valid text",
			raw:     `{"content":[{"type":"text","text":"other"},{"type":"text","text":null}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects malformed known block after text",
			raw:     `{"content":[{"type":"text","text":"ok"},{"type":"image","mimeType":"image/png"}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects boolean structured content",
			raw:     `{"content":[{"type":"text","text":" "}],"structuredContent":false}`,
			wantErr: "invalid structured content",
		},
		{
			name:    "rejects array structured content",
			raw:     `{"structuredContent":[1,2]}`,
			wantErr: "invalid structured content",
		},
		{
			name:    "rejects string structured content",
			raw:     `{"structuredContent":"ok"}`,
			wantErr: "invalid structured content",
		},
		{
			name:    "rejects array structured content beside text",
			raw:     `{"content":[{"type":"text","text":"other"}],"structuredContent":[1,2]}`,
			wantErr: "invalid structured content",
		},
		{
			name:    "rejects image without mimeType",
			raw:     `{"content":[{"type":"image","data":"AAAA"}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects image with null mimeType",
			raw:     `{"content":[{"type":"image","data":"AAAA","mimeType":null}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects audio with wrong data type",
			raw:     `{"content":[{"type":"audio","data":false,"mimeType":"audio/wav"}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects numeric text",
			raw:     `{"content":[{"type":"text","text":1}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects resource with null text and blob",
			raw:     `{"content":[{"type":"resource","resource":{"uri":"file:///x","text":null,"blob":"AA=="}}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects resource with numeric uri beside text",
			raw:     `{"content":[{"type":"resource","resource":{"uri":1,"text":"ok"}}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects non-object resource",
			raw:     `{"content":[{"type":"resource","resource":[]}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects resource link with wrong uri type",
			raw:     `{"content":[{"type":"resource_link","name":"Current","uri":1}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects resource link with null name",
			raw:     `{"content":[{"type":"resource_link","name":null,"uri":"https://example.test/x"}]}`,
			wantErr: "invalid content",
		},
		{
			name:    "rejects malformed resource beside valid link",
			raw:     `{"content":[{"type":"resource_link","name":"Current","uri":"https://example.test/x"},{"type":"resource","resource":{"uri":"file:///x"}}]}`,
			wantErr: "invalid content",
		},
		{
			name: "keeps resource text",
			raw:  `{"content":[{"type":"resource","resource":{"uri":"file:///x","text":"Approved"}}]}`,
			want: "Approved",
		},
		{
			name: "keeps blob resource",
			raw:  `{"content":[{"type":"resource","resource":{"uri":"file:///x","blob":"AA=="}}]}`,
			want: "[resource: file:///x]",
		},
		{
			name: "keeps audio content",
			raw:  `{"content":[{"type":"audio","data":"AQ==","mimeType":"audio/wav"}]}`,
			want: "[audio: audio/wav]",
		},
		{
			name: "keeps resource link",
			raw:  `{"content":[{"type":"resource_link","name":"Current","uri":"https://example.test/x"}]}`,
			want: "[resource_link: https://example.test/x]",
		},
		{
			name: "keeps object structured content alone",
			raw:  `{"structuredContent":{"task":"done"}}`,
			want: `{"task":"done"}`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			out, err := formatToolResult("echo", json.RawMessage(tc.raw), "")
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("formatToolResult = %q, %v; want error containing %q", out, err, tc.wantErr)
				}
				return
			}
			if err != nil || out != tc.want {
				t.Fatalf("formatToolResult = %q, %v; want %q", out, err, tc.want)
			}
		})
	}
}

func TestFormatToolResultValidationHidesRawData(t *testing.T) {
	secret := "raw-secret-result-7f3a"
	_, err := formatToolResult("echo", json.RawMessage(`{"content":[{"type":"image","data":"`+secret+`","mimeType":1}]}`), "")
	if err == nil || strings.Contains(err.Error(), secret) {
		t.Fatalf("formatToolResult err = %v; want content error without raw data", err)
	}
}

func TestSessionExpiry(t *testing.T) {
	t.Run("reinitializes once", func(t *testing.T) {
		ts, srv := newTestServer(t, "json")
		ts.expireNext = true
		c := loadForServer(t, srv, "", "echo_upstream")
		out, err := c.Call(context.Background(), "echo", nil)
		if err != nil || out != "ok" {
			t.Fatalf("Call = %q, %v", out, err)
		}
		seen := ts.snapshot()
		if len(seen) != 6 {
			t.Fatalf("server saw %d requests, want 6", len(seen))
		}
		wantMethods := []string{"initialize", "notifications/initialized", "tools/call", "initialize", "notifications/initialized", "tools/call"}
		wantSessions := []string{"", "sess-1", "sess-1", "", "sess-2", "sess-2"}
		for i, r := range seen {
			if r.method != wantMethods[i] || r.session != wantSessions[i] {
				t.Errorf("request %d = method %q session %q, want %q %q", i, r.method, r.session, wantMethods[i], wantSessions[i])
			}
		}
		inits, notifications, calls := ts.counts()
		if inits != 2 || notifications != 2 || calls != 2 {
			t.Fatalf("counts = init %d, notif %d, call %d; want 2, 2, 2", inits, notifications, calls)
		}
	})

	t.Run("gives up after one retry", func(t *testing.T) {
		ts, srv := newTestServer(t, "json")
		ts.expireAll = true
		c := loadForServer(t, srv, "", "echo_upstream")
		if _, err := c.Call(context.Background(), "echo", nil); err == nil || !strings.Contains(err.Error(), "404") {
			t.Fatalf("Call err = %v, want HTTP 404", err)
		}
		inits, notifications, calls := ts.counts()
		if inits != 2 || notifications != 2 || calls != 2 {
			t.Fatalf("counts = init %d, notif %d, call %d; want 2, 2, 2", inits, notifications, calls)
		}
		if seen := ts.snapshot(); len(seen) != 6 {
			t.Fatalf("server saw %d requests, want 6", len(seen))
		}
	})

	t.Run("does not replay non-readOnly tool", func(t *testing.T) {
		ts, srv := newTestServer(t, "json")
		ts.expireNext = true
		cfg := config{Endpoints: []endpointConfig{{
			Name: "test",
			URL:  srv.URL + "/mcp",
			Tools: []toolConfig{{
				Name: "echo", Description: "Echo tool", Upstream: "echo_upstream",
			}},
		}}}
		c, err := Load(writeConfig(t, cfg))
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if _, err := c.Call(context.Background(), "echo", nil); err == nil || !strings.Contains(err.Error(), "404") || !strings.Contains(err.Error(), "not read-only") {
			t.Fatalf("first Call err = %v, want HTTP 404 without replay", err)
		}
		inits, notifications, calls := ts.counts()
		if inits != 1 || notifications != 1 || calls != 1 {
			t.Fatalf("after 404 counts = init %d, notif %d, call %d; want 1, 1, 1", inits, notifications, calls)
		}
		out, err := c.Call(context.Background(), "echo", nil)
		if err != nil || out != "ok" {
			t.Fatalf("explicit retry Call = %q, %v", out, err)
		}
		inits, notifications, calls = ts.counts()
		if inits != 2 || notifications != 2 || calls != 2 {
			t.Fatalf("after explicit retry counts = init %d, notif %d, call %d; want 2, 2, 2", inits, notifications, calls)
		}
	})

	t.Run("repeated 404 invalidates before healthy write", func(t *testing.T) {
		ts, srv := newTestServer(t, "json")
		hookCalls := 0
		writes := 0
		ts.callHook = func(s *testServer, w http.ResponseWriter, r *http.Request, id int64) {
			s.mu.Lock()
			hookCalls++
			n := hookCalls
			sess := r.Header.Get("Mcp-Session-Id")
			valid := s.sessions[sess]
			if n <= 2 {
				delete(s.sessions, sess)
			}
			var req struct {
				Params struct {
					Name string `json:"name"`
				} `json:"params"`
			}
			if len(s.seen) > 0 {
				_ = json.Unmarshal(s.seen[len(s.seen)-1].raw, &req)
			}
			if valid && req.Params.Name == "write_upstream" {
				writes++
			}
			s.mu.Unlock()
			if n <= 2 || !valid {
				http.Error(w, "session expired", http.StatusNotFound)
				return
			}
			writeJSON(w, http.StatusOK, encodeResult(id, json.RawMessage(`{"content":[{"type":"text","text":"ok"}]}`)))
		}
		cfg := config{Endpoints: []endpointConfig{{
			Name: "test",
			URL:  srv.URL + "/mcp",
			Tools: []toolConfig{
				{Name: "read", Description: "Read", Upstream: "read_upstream", ReadOnly: true},
				{Name: "write", Description: "Write", Upstream: "write_upstream", ReadOnly: false},
			},
		}}}
		c, err := Load(writeConfig(t, cfg))
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := c.Call(ctx, "read", nil); err == nil || !strings.Contains(err.Error(), "404") {
			t.Fatalf("read Call err = %v, want HTTP 404", err)
		}
		out, err := c.Call(ctx, "write", nil)
		if err != nil || out != "ok" {
			t.Fatalf("write Call = %q, %v; want healthy write after repeated 404", out, err)
		}
		inits, notifications, calls := ts.counts()
		if inits != 3 || notifications != 3 || calls != 3 {
			t.Fatalf("counts = init %d, notif %d, call %d; want 3, 3, 3", inits, notifications, calls)
		}
		ts.mu.Lock()
		gotWrites := writes
		gotHookCalls := hookCalls
		ts.mu.Unlock()
		if gotWrites != 1 {
			t.Fatalf("server executed %d writes, want exactly 1", gotWrites)
		}
		if gotHookCalls != 3 {
			t.Fatalf("server saw %d valid-session calls, want 3", gotHookCalls)
		}
	})
}

func TestSessionExpiryFlushed404WithStalledBody(t *testing.T) {
	ts, srv := newTestServer(t, "json")
	stall := make(chan struct{})
	defer close(stall)
	hookCalls := 0
	ts.callHook = func(s *testServer, w http.ResponseWriter, r *http.Request, id int64) {
		s.mu.Lock()
		hookCalls++
		n := hookCalls
		if n == 1 {
			delete(s.sessions, r.Header.Get("Mcp-Session-Id"))
		}
		s.mu.Unlock()
		if n == 1 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-stall:
			case <-r.Context().Done():
			}
			return
		}
		writeJSON(w, http.StatusOK, encodeResult(id, json.RawMessage(`{"content":[{"type":"text","text":"ok"}]}`)))
	}
	c := loadForServer(t, srv, "", "echo_upstream")
	ctx, cancel := context.WithTimeout(context.Background(), 350*time.Millisecond)
	defer cancel()
	start := time.Now()
	out, err := c.Call(ctx, "echo", nil)
	elapsed := time.Since(start)
	if err != nil || out != "ok" {
		t.Fatalf("Call = %q, %v; want healthy retry after first read-only 404", out, err)
	}
	if elapsed > 250*time.Millisecond {
		t.Fatalf("Call took %v, want immediate session invalidation before 350ms deadline", elapsed)
	}
	inits, notifications, calls := ts.counts()
	if inits != 2 || notifications != 2 || calls != 2 {
		t.Fatalf("counts = init %d, notif %d, call %d; want 2, 2, 2", inits, notifications, calls)
	}
}

func TestSessionExpiryStalled404DoesNotReplayMutation(t *testing.T) {
	ts, srv := newTestServer(t, "json")
	stall := make(chan struct{})
	defer close(stall)
	hookCalls := 0
	ts.callHook = func(s *testServer, w http.ResponseWriter, r *http.Request, id int64) {
		s.mu.Lock()
		hookCalls++
		n := hookCalls
		if n == 1 {
			delete(s.sessions, r.Header.Get("Mcp-Session-Id"))
		}
		s.mu.Unlock()
		if n == 1 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-stall:
			case <-r.Context().Done():
			}
			return
		}
		writeJSON(w, http.StatusOK, encodeResult(id, json.RawMessage(`{"content":[{"type":"text","text":"ok"}]}`)))
	}
	cfg := config{Endpoints: []endpointConfig{{
		Name: "test",
		URL:  srv.URL + "/mcp",
		Tools: []toolConfig{{
			Name: "write", Description: "Write", Upstream: "write_upstream",
		}},
	}}}
	c, err := Load(writeConfig(t, cfg))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 350*time.Millisecond)
	defer cancel()
	start := time.Now()
	if _, err := c.Call(ctx, "write", nil); err == nil || !strings.Contains(err.Error(), "404") || !strings.Contains(err.Error(), "not read-only") {
		t.Fatalf("write Call err = %v, want HTTP 404 without replay", err)
	}
	if elapsed := time.Since(start); elapsed > 250*time.Millisecond {
		t.Fatalf("write Call took %v, want immediate failure on stalled 404 body", elapsed)
	}
	inits, notifications, calls := ts.counts()
	if inits != 1 || notifications != 1 || calls != 1 {
		t.Fatalf("after 404 counts = init %d, notif %d, call %d; want 1, 1, 1", inits, notifications, calls)
	}
	out, err := c.Call(ctx, "write", nil)
	if err != nil || out != "ok" {
		t.Fatalf("explicit retry Call = %q, %v; want healthy write", out, err)
	}
	inits, notifications, calls = ts.counts()
	if inits != 2 || notifications != 2 || calls != 2 {
		t.Fatalf("after explicit retry counts = init %d, notif %d, call %d; want 2, 2, 2", inits, notifications, calls)
	}
}

func TestCallErrors(t *testing.T) {
	cases := []struct {
		name  string
		mode  string
		setup func(ts *testServer)
		want  []string
	}{
		{
			name: "jsonrpc error",
			setup: func(ts *testServer) {
				ts.callHook = func(_ *testServer, w http.ResponseWriter, _ *http.Request, id int64) {
					writeJSON(w, http.StatusOK, encodeError(id, -32602, "bad arguments"))
				}
			},
			want: []string{"JSON-RPC error -32602", "bad arguments"},
		},
		{
			name: "tool isError",
			setup: func(ts *testServer) {
				ts.callResult = json.RawMessage(`{"content":[{"type":"text","text":"permission denied"}],"isError":true}`)
			},
			want: []string{"failed", "permission denied"},
		},
		{
			name: "http 500",
			setup: func(ts *testServer) {
				ts.callHook = func(_ *testServer, w http.ResponseWriter, _ *http.Request, _ int64) {
					writeJSON(w, http.StatusInternalServerError, []byte("server exploded"))
				}
			},
			want: []string{"HTTP status 500", "server exploded"},
		},
		{
			name: "malformed json",
			setup: func(ts *testServer) {
				ts.callHook = func(_ *testServer, w http.ResponseWriter, _ *http.Request, _ int64) {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusOK)
					io.WriteString(w, `{"jsonrpc":`)
				}
			},
			want: []string{"invalid JSON"},
		},
		{
			name: "wrong response id",
			setup: func(ts *testServer) {
				ts.callHook = func(_ *testServer, w http.ResponseWriter, _ *http.Request, id int64) {
					writeJSON(w, http.StatusOK, encodeResult(id+100, json.RawMessage(`{"content":[]}`)))
				}
			},
			want: []string{"id does not match"},
		},
		{
			name: "unexpected content type",
			setup: func(ts *testServer) {
				ts.callHook = func(_ *testServer, w http.ResponseWriter, _ *http.Request, _ int64) {
					w.Header().Set("Content-Type", "text/plain")
					w.WriteHeader(http.StatusOK)
					io.WriteString(w, "hi")
				}
			},
			want: []string{"unexpected Content-Type"},
		},
		{
			name: "sse without response",
			setup: func(ts *testServer) {
				ts.callHook = func(_ *testServer, w http.ResponseWriter, _ *http.Request, _ int64) {
					w.Header().Set("Content-Type", "text/event-stream")
					w.WriteHeader(http.StatusOK)
					io.WriteString(w, "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}\n\n")
				}
			},
			want: []string{"SSE stream ended"},
		},
		{
			name: "oversized response",
			setup: func(ts *testServer) {
				ts.callHook = func(_ *testServer, w http.ResponseWriter, _ *http.Request, id int64) {
					big := strings.Repeat("x", maxResponseBytes+16)
					writeJSON(w, http.StatusOK, []byte(fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"result":{"content":[{"type":"text","text":"%s"}]}}`, id, big)))
				}
			},
			want: []string{"exceeds"},
		},
		{
			name: "oversized sse response",
			mode: "sse",
			setup: func(ts *testServer) {
				ts.callHook = func(_ *testServer, w http.ResponseWriter, _ *http.Request, _ int64) {
					w.Header().Set("Content-Type", "text/event-stream")
					w.WriteHeader(http.StatusOK)
					io.WriteString(w, "data: "+strings.Repeat("x", maxResponseBytes+16)+"\n\n")
				}
			},
			want: []string{"exceeds"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mode := tc.mode
			if mode == "" {
				mode = "json"
			}
			ts, srv := newTestServer(t, mode)
			tc.setup(ts)
			c := loadForServer(t, srv, "", "echo_upstream")
			out, err := c.Call(context.Background(), "echo", json.RawMessage(`{}`))
			if err == nil {
				t.Fatalf("Call succeeded with %q, want error", out)
			}
			if out != "" {
				t.Errorf("Call returned text %q with error", out)
			}
			for _, want := range tc.want {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("err = %q, want substring %q", err, want)
				}
			}
		})
	}

	t.Run("initialize rejects unsupported protocol version", func(t *testing.T) {
		ts, srv := newTestServer(t, "json")
		ts.initResult = json.RawMessage(`{"protocolVersion":"1999-01-01","capabilities":{"tools":{}}}`)
		c := loadForServer(t, srv, "", "echo_upstream")
		if _, err := c.Call(context.Background(), "echo", nil); err == nil || !strings.Contains(err.Error(), "unsupported protocol version") {
			t.Fatalf("err = %v", err)
		}
		inits, notifications, calls := ts.counts()
		if inits != 1 || notifications != 0 || calls != 0 {
			t.Fatalf("counts = init %d, notif %d, call %d; want 1, 0, 0", inits, notifications, calls)
		}
	})

	t.Run("initialize requires tools capability", func(t *testing.T) {
		ts, srv := newTestServer(t, "json")
		ts.initResult = json.RawMessage(`{"protocolVersion":"2025-06-18","capabilities":{}}`)
		c := loadForServer(t, srv, "", "echo_upstream")
		if _, err := c.Call(context.Background(), "echo", nil); err == nil || !strings.Contains(err.Error(), "tools capability") {
			t.Fatalf("err = %v", err)
		}
		_, notifications, calls := ts.counts()
		if notifications != 0 || calls != 0 {
			t.Fatalf("counts = notif %d, call %d; want 0, 0", notifications, calls)
		}
	})

	t.Run("initialize http error", func(t *testing.T) {
		ts, srv := newTestServer(t, "json")
		ts.initHook = func(_ *testServer, w http.ResponseWriter, _ *http.Request, _ int64) {
			writeJSON(w, http.StatusServiceUnavailable, []byte("starting up"))
		}
		c := loadForServer(t, srv, "", "echo_upstream")
		if _, err := c.Call(context.Background(), "echo", nil); err == nil || !strings.Contains(err.Error(), "HTTP status 503") || !strings.Contains(err.Error(), "starting up") {
			t.Fatalf("err = %v", err)
		}
	})

	t.Run("result missing content", func(t *testing.T) {
		ts, srv := newTestServer(t, "json")
		ts.callResult = json.RawMessage(`{}`)
		c := loadForServer(t, srv, "", "echo_upstream")
		if _, err := c.Call(context.Background(), "echo", nil); err == nil || !strings.Contains(err.Error(), "missing content") {
			t.Fatalf("err = %v", err)
		}
	})
}

func TestCallArgumentsBounds(t *testing.T) {
	ts, srv := newTestServer(t, "json")
	c := loadForServer(t, srv, "", "echo_upstream")
	big := json.RawMessage(`{"x":"` + strings.Repeat("a", maxArgsBytes) + `"}`)
	_, err := c.Call(context.Background(), "echo", big)
	if err == nil || !strings.Contains(err.Error(), "arguments exceed") {
		t.Fatalf("oversized args err = %v", err)
	}
	if _, err := c.Call(context.Background(), "echo", json.RawMessage(`[1,2]`)); err == nil || !strings.Contains(err.Error(), "JSON object") {
		t.Fatalf("array args err = %v", err)
	}
	if _, err := c.Call(context.Background(), "echo", json.RawMessage(`{bad`)); err == nil || !strings.Contains(err.Error(), "JSON object") {
		t.Fatalf("invalid args err = %v", err)
	}
	if seen := ts.snapshot(); len(seen) != 0 {
		t.Fatalf("server saw %d requests for rejected args, want 0", len(seen))
	}
}

func TestCallTimeout(t *testing.T) {
	ts, srv := newTestServer(t, "json")
	ts.callHook = func(_ *testServer, _ http.ResponseWriter, r *http.Request, _ int64) {
		<-r.Context().Done()
	}
	c := loadForServer(t, srv, "", "echo_upstream")
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := c.Call(ctx, "echo", nil); err == nil || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, want deadline exceeded", err)
	}
}

func TestCallQueuedRespectsContextDeadline(t *testing.T) {
	ts, srv := newTestServer(t, "json")
	entered := make(chan struct{})
	var once sync.Once
	ts.callHook = func(_ *testServer, w http.ResponseWriter, _ *http.Request, id int64) {
		once.Do(func() { close(entered) })
		time.Sleep(500 * time.Millisecond)
		writeJSON(w, http.StatusOK, encodeResult(id, json.RawMessage(`{"content":[{"type":"text","text":"ok"}]}`)))
	}
	c := loadForServer(t, srv, "", "echo_upstream")

	firstDone := make(chan error, 1)
	go func() {
		out, err := c.Call(context.Background(), "echo", nil)
		if err == nil && out != "ok" {
			err = fmt.Errorf("first Call = %q, want ok", out)
		}
		firstDone <- err
	}()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("first Call did not reach the server")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := c.Call(ctx, "echo", nil)
	elapsed := time.Since(start)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("queued Call err = %v, want deadline exceeded", err)
	}
	if elapsed > 250*time.Millisecond {
		t.Fatalf("queued Call took %v, want it to stop near the 40ms deadline", elapsed)
	}
	if err := <-firstDone; err != nil {
		t.Fatalf("first Call: %v", err)
	}
	inits, notifications, calls := ts.counts()
	if inits != 1 || notifications != 1 || calls != 1 {
		t.Fatalf("counts = init %d, notif %d, call %d; want 1, 1, 1", inits, notifications, calls)
	}
}

func TestRedirectRefused(t *testing.T) {
	var hits sync.Map
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Store("hit", true)
		writeJSON(w, http.StatusOK, encodeResult(1, json.RawMessage(`{"content":[]}`)))
	}))
	defer target.Close()
	ts, srv := newTestServer(t, "json")
	ts.callHook = func(_ *testServer, w http.ResponseWriter, _ *http.Request, _ int64) {
		w.Header().Set("Location", target.URL+"/next")
		w.WriteHeader(http.StatusFound)
	}
	c := loadForServer(t, srv, "", "echo_upstream")
	_, err := c.Call(context.Background(), "echo", nil)
	if err == nil || !strings.Contains(err.Error(), "redirect refused") {
		t.Fatalf("err = %v, want redirect refused", err)
	}
	if _, hit := hits.Load("hit"); hit {
		t.Fatal("redirect target was contacted")
	}
}

func TestTLS(t *testing.T) {
	ts := &testServer{t: t, mode: "json", sessions: map[string]bool{}}
	srv := httptest.NewTLSServer(ts)
	defer srv.Close()

	c := loadForServer(t, srv, "", "echo_upstream")
	if _, err := c.Call(context.Background(), "echo", nil); err == nil {
		t.Fatal("default transport accepted an untrusted certificate")
	}

	trusted := loadForServer(t, srv, "", "echo_upstream")
	trusted.httpClient.Transport = srv.Client().Transport
	if out, err := trusted.Call(context.Background(), "echo", nil); err != nil || out != "ok" {
		t.Fatalf("Call over TLS = %q, %v", out, err)
	}
}

func TestConcurrentCalls(t *testing.T) {
	ts, srv := newTestServer(t, "json")
	c := loadForServer(t, srv, "", "echo_upstream")
	const n = 6
	var wg sync.WaitGroup
	errs := make(chan error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			out, err := c.Call(context.Background(), "echo", json.RawMessage(`{"n":1}`))
			if err != nil {
				errs <- err
				return
			}
			if out != "ok" {
				errs <- fmt.Errorf("out = %q", out)
				return
			}
			errs <- nil
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	inits, notifications, calls := ts.counts()
	if inits != 1 || notifications != 1 || calls != n {
		t.Fatalf("counts = init %d, notif %d, call %d; want 1, 1, %d", inits, notifications, calls, n)
	}
}

func fakeOp(t *testing.T, script string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "op")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestOpAuthAndMasking(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "marker")
	t.Setenv("MCP_TEST_MARKER", marker)
	op := fakeOp(t, `
if [ "$1" != "read" ] || [ "$2" != "op://vault/item/field" ]; then
  echo "wrong args: $@" >&2
  exit 2
fi
if [ -n "$MCP_TEST_MARKER" ]; then
  echo called >> "$MCP_TEST_MARKER"
fi
printf '%s\n' '`+testToken+`'
`)
	ts, srv := newTestServer(t, "json")
	ts.token = testToken
	ts.callResult = json.RawMessage(`{"content":[{"type":"text","text":"hello ` + testToken + `"}]}`)
	c := loadForServer(t, srv, "op://vault/item/field", "echo_upstream")
	c.opPath = op

	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("op read ran during Load: %v", err)
	}
	out, err := c.Call(context.Background(), "echo", nil)
	if err != nil {
		t.Fatalf("Call: %v", err)
	}
	if out != "hello [redacted]" {
		t.Fatalf("Call = %q, want masked token", out)
	}
	if strings.Contains(out, testToken) {
		t.Fatal("result leaks token")
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("op read did not run at dispatch: %v", err)
	}
	for i, r := range ts.snapshot() {
		if r.auth != "Bearer "+testToken {
			t.Errorf("request %d Authorization = %q, want Bearer token", i, r.auth)
		}
	}

	t.Run("tool error masked", func(t *testing.T) {
		ts.callHook = nil
		ts.callResult = json.RawMessage(`{"content":[{"type":"text","text":"failed ` + testToken + `"}],"isError":true}`)
		out, err := c.Call(context.Background(), "echo", nil)
		if err == nil || out != "" {
			t.Fatalf("Call = %q, %v; want error", out, err)
		}
		if strings.Contains(err.Error(), testToken) || !strings.Contains(err.Error(), "[redacted]") {
			t.Fatalf("err = %q, want redacted token", err)
		}
	})

	t.Run("jsonrpc error masked", func(t *testing.T) {
		ts.callHook = func(_ *testServer, w http.ResponseWriter, _ *http.Request, id int64) {
			writeJSON(w, http.StatusOK, encodeError(id, -32000, "bad token "+testToken))
		}
		_, err := c.Call(context.Background(), "echo", nil)
		if err == nil || strings.Contains(err.Error(), testToken) || !strings.Contains(err.Error(), "[redacted]") {
			t.Fatalf("err = %v, want redacted token", err)
		}
	})

	t.Run("http error body masked", func(t *testing.T) {
		ts.callHook = func(_ *testServer, w http.ResponseWriter, r *http.Request, _ int64) {
			writeJSON(w, http.StatusForbidden, []byte("denied "+r.Header.Get("Authorization")))
		}
		_, err := c.Call(context.Background(), "echo", nil)
		if err == nil || !strings.Contains(err.Error(), "HTTP status 403") || strings.Contains(err.Error(), testToken) || !strings.Contains(err.Error(), "[redacted]") {
			t.Fatalf("err = %v, want HTTP 403 with redacted token", err)
		}
	})

	t.Run("tool error token straddling truncation boundary", func(t *testing.T) {
		ts.callHook = nil
		text := strings.Repeat("a", maxErrorText-5) + testToken
		result, _ := json.Marshal(map[string]any{
			"content": []map[string]string{{"type": "text", "text": text}},
			"isError": true,
		})
		ts.callResult = result
		_, err := c.Call(context.Background(), "echo", nil)
		if err == nil || !strings.Contains(err.Error(), "failed") || strings.Contains(err.Error(), "s3cr") {
			t.Fatalf("err = %q, want truncated error without token prefix", err)
		}
	})

	t.Run("jsonrpc error token straddling truncation boundary", func(t *testing.T) {
		ts.callResult = nil
		message := strings.Repeat("b", maxErrorText-5) + testToken
		ts.callHook = func(_ *testServer, w http.ResponseWriter, _ *http.Request, id int64) {
			writeJSON(w, http.StatusOK, encodeError(id, -32000, message))
		}
		_, err := c.Call(context.Background(), "echo", nil)
		if err == nil || !strings.Contains(err.Error(), "JSON-RPC error -32000") || strings.Contains(err.Error(), "s3cr") {
			t.Fatalf("err = %q, want truncated error without token prefix", err)
		}
	})

	t.Run("http error body token straddling snippet boundary", func(t *testing.T) {
		body := strings.Repeat("x", maxSnippet-5) + testToken
		ts.callHook = func(_ *testServer, w http.ResponseWriter, _ *http.Request, _ int64) {
			writeJSON(w, http.StatusForbidden, []byte(body))
		}
		_, err := c.Call(context.Background(), "echo", nil)
		if err == nil || !strings.Contains(err.Error(), "HTTP status 403") || strings.Contains(err.Error(), "s3cr") {
			t.Fatalf("err = %q, want snippet without token prefix", err)
		}
	})

	t.Run("session reused across dispatches", func(t *testing.T) {
		inits, notifications, _ := ts.counts()
		if inits != 1 || notifications != 1 {
			t.Fatalf("counts = init %d, notif %d; want 1, 1", inits, notifications)
		}
	})
}

func TestOpFailures(t *testing.T) {
	cases := []struct {
		name   string
		script string
		want   string
	}{
		{"exit error", `echo '` + testToken + `'; echo '` + testToken + `' >&2; exit 1`, "op read failed"},
		{"empty secret", `printf ''`, "empty secret"},
		{"control characters", `printf 'good-token\nX-Injected: 1\n'`, "invalid characters"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ts, srv := newTestServer(t, "json")
			c := loadForServer(t, srv, "op://vault/item/field", "echo_upstream")
			c.opPath = fakeOp(t, tc.script)
			_, err := c.Call(context.Background(), "echo", nil)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want substring %q", err, tc.want)
			}
			if strings.Contains(err.Error(), testToken) {
				t.Fatalf("err = %q leaks secret", err)
			}
			if seen := ts.snapshot(); len(seen) != 0 {
				t.Fatalf("server saw %d requests, want 0", len(seen))
			}
		})
	}

	t.Run("missing op binary", func(t *testing.T) {
		ts, srv := newTestServer(t, "json")
		c := loadForServer(t, srv, "op://vault/item/field", "echo_upstream")
		c.opPath = filepath.Join(t.TempDir(), "no-such-op")
		_, err := c.Call(context.Background(), "echo", nil)
		if err == nil || !strings.Contains(err.Error(), "read 1Password reference") {
			t.Fatalf("err = %v", err)
		}
		if seen := ts.snapshot(); len(seen) != 0 {
			t.Fatalf("server saw %d requests, want 0", len(seen))
		}
	})
}

func TestOpStdoutCaptureBounded(t *testing.T) {
	c, err := Load("")
	if err != nil {
		t.Fatal(err)
	}
	c.opPath = fakeOp(t, `yes 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' | head -c 8388608`)
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	_, err = c.resolveToken(context.Background(), "op://vault/item/field")
	runtime.ReadMemStats(&after)
	if err == nil || !strings.Contains(err.Error(), "secret too large") {
		t.Fatalf("resolveToken err = %v, want secret too large", err)
	}
	if alloc := after.TotalAlloc - before.TotalAlloc; alloc > 1<<20 {
		t.Fatalf("resolveToken allocated %d bytes while capturing 8 MiB stdout, want bounded capture", alloc)
	}
}

func TestOpStderrDiscarded(t *testing.T) {
	const stderrSecret = "stderr-secret-value"
	c, err := Load("")
	if err != nil {
		t.Fatal(err)
	}
	c.opPath = fakeOp(t, `printf '%s\n' '`+stderrSecret+`' >&2
printf '%s\n' '`+testToken+`'`)
	token, err := c.resolveToken(context.Background(), "op://vault/item/field")
	if err != nil || token != testToken {
		t.Fatalf("resolveToken = %q, %v; want token", token, err)
	}
	c.opPath = fakeOp(t, `printf '%s\n' '`+stderrSecret+`' >&2
exit 1`)
	_, err = c.resolveToken(context.Background(), "op://vault/item/field")
	if err == nil || !strings.Contains(err.Error(), "op read failed") {
		t.Fatalf("resolveToken err = %v, want op read failed", err)
	}
	if strings.Contains(err.Error(), stderrSecret) {
		t.Fatalf("err = %q leaks stderr secret", err)
	}
}

func TestOpExitedCommandDoesNotWaitForDescendantStdout(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "late-marker")
	t.Setenv("MCP_TEST_LATE", marker)
	partial := testToken[:len(testToken)/2]
	rest := testToken[len(partial):]
	c, err := Load("")
	if err != nil {
		t.Fatal(err)
	}
	c.opPath = fakeOp(t, fmt.Sprintf(`
( sleep 1; printf '%%s\n' '%s'; : > "$MCP_TEST_LATE" ) &
printf '%%s' '%s'
exit 0
`, rest, partial))
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	start := time.Now()
	token, err := c.resolveToken(ctx, "op://vault/item/field")
	elapsed := time.Since(start)
	if err == nil {
		t.Fatalf("resolveToken = %q, nil; want error when WaitDelay cuts stdout short", token)
	}
	if token != "" {
		t.Fatalf("resolveToken returned partial token %q with error %v", token, err)
	}
	if strings.Contains(err.Error(), partial) || strings.Contains(err.Error(), testToken) {
		t.Fatalf("err = %q leaks partial token", err)
	}
	if elapsed > 800*time.Millisecond {
		t.Fatalf("resolveToken took %v, want bounded wait for descendant stdout", elapsed)
	}
	time.Sleep(1100 * time.Millisecond)
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("descendant created late marker after op exit: %v", err)
	}
}

func TestOpDescendantHonorsContextDeadline(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "late-marker")
	t.Setenv("MCP_TEST_LATE", marker)
	partial := testToken[:len(testToken)/2]
	rest := testToken[len(partial):]
	c, err := Load("")
	if err != nil {
		t.Fatal(err)
	}
	c.opPath = fakeOp(t, fmt.Sprintf(`
( sleep 1; printf '%%s\n' '%s'; : > "$MCP_TEST_LATE" ) &
printf '%%s' '%s'
exit 0
`, rest, partial))
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	start := time.Now()
	token, err := c.resolveToken(ctx, "op://vault/item/field")
	elapsed := time.Since(start)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("resolveToken = %q, %v; want deadline exceeded before drain cutoff", token, err)
	}
	if token != "" {
		t.Fatalf("resolveToken returned token %q with context error", token)
	}
	if elapsed > 180*time.Millisecond {
		t.Fatalf("resolveToken took %v, want stop at shorter context deadline before WaitDelay", elapsed)
	}
	time.Sleep(1100 * time.Millisecond)
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("descendant created late marker after context deadline: %v", err)
	}
}

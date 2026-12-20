package desktop

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const literalArg = "literal;$(echo not-a-shell)"

type cfgTool struct {
	Name        string          `json:"name"`
	Upstream    string          `json:"upstream"`
	Description string          `json:"description"`
	ReadOnly    bool            `json:"readOnly"`
	InputSchema json.RawMessage `json:"inputSchema,omitempty"`
}

type testCfg struct {
	Command string    `json:"command"`
	Args    []string  `json:"args"`
	Tools   []cfgTool `json:"tools"`
}

func writeConfig(t *testing.T, tools []cfgTool, mode string) string {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	cfg := testCfg{
		Command: exe,
		Args:    []string{"-test.run=^TestHelperProcess$", "--", literalArg, mode},
		Tools:   tools,
	}
	b, err := json.Marshal(cfg)
	if err != nil {
		t.Fatalf("marshal config: %v", err)
	}
	path := filepath.Join(t.TempDir(), "desktop.json")
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}
	return path
}

const echoSchema = `{"type":"object","properties":{"text":{"type":"string"},"count":{"type":"integer","minimum":0}},"required":["text"],"additionalProperties":false}`

const complexSchema = `{"type":"object","properties":{"mode":{"type":"string","enum":["read","write"]},"items":{"type":"array","items":{"type":"object","properties":{"n":{"type":"integer"}},"required":["n"],"additionalProperties":false},"maxItems":2}},"additionalProperties":false}`

func stdTools() []cfgTool {
	return []cfgTool{
		{Name: "desktop_echo", Upstream: "echo", Description: "Echo test tool.", ReadOnly: true, InputSchema: json.RawMessage(echoSchema)},
		{Name: "desktop_free", Upstream: "echo", Description: "Echo without a schema."},
		{Name: "desktop_schema", Upstream: "echo", Description: "Complex schema.", InputSchema: json.RawMessage(complexSchema)},
		{Name: "desktop_observe", Upstream: "observe", Description: "Observe."},
		{Name: "desktop_structured", Upstream: "structured", Description: "Structured."},
		{Name: "desktop_fail", Upstream: "fail", Description: "Fail."},
		{Name: "desktop_slow", Upstream: "slow", Description: "Slow."},
		{Name: "desktop_crash", Upstream: "crash", Description: "Crash."},
		{Name: "desktop_garbage", Upstream: "garbage", Description: "Garbage."},
		{Name: "desktop_huge", Upstream: "huge", Description: "Huge."},
		{Name: "desktop_longtext", Upstream: "longtext", Description: "Long text."},
		{Name: "desktop_ask", Upstream: "ask", Description: "Ask."},
		{Name: "desktop_noisy", Upstream: "noisy", Description: "Noisy."},
		{Name: "desktop_badupstream", Upstream: "no_such_tool", Description: "Unknown upstream."},
		{Name: "desktop_badresult", Upstream: "badresult", Description: "Malformed result cases.", InputSchema: json.RawMessage(`{"type":"object","properties":{"kind":{"type":"string"}},"required":["kind"],"additionalProperties":false}`)},
		{Name: "desktop_delay", Upstream: "delay", Description: "Delay and echo.", InputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"},"ms":{"type":"integer","minimum":0}},"required":["path","ms"],"additionalProperties":false}`)},
		{Name: "desktop_dispatch_die", Upstream: "dispatch_die", Description: "Record one dispatch then exit.", InputSchema: json.RawMessage(`{"type":"object","properties":{"path":{"type":"string"}},"required":["path"],"additionalProperties":false}`)},
		{Name: "desktop_structured_image", Upstream: "image_structured", Description: "Image with structured content.", InputSchema: json.RawMessage(`{"type":"object","properties":{"kind":{"type":"string"}},"additionalProperties":false}`)},
	}
}

func setup(t *testing.T, mode string, tools []cfgTool) *Client {
	t.Helper()
	if tools == nil {
		tools = stdTools()
	}
	c, err := Load(writeConfig(t, tools, mode))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	t.Cleanup(func() { _ = c.Close() })
	return c
}

type echoResult struct {
	PID        int            `json:"pid"`
	Tool       string         `json:"tool"`
	Arguments  map[string]any `json:"arguments"`
	Tail       []string       `json:"tail"`
	Calls      int            `json:"calls"`
	Inits      int            `json:"inits"`
	TokenSeen  bool           `json:"tokenSeen"`
	SecretSeen bool           `json:"secretSeen"`
	Display    string         `json:"display"`
	PathSet    bool           `json:"pathSet"`
}

func callEcho(t *testing.T, c *Client, tool, args string) echoResult {
	t.Helper()
	text, err := c.Call(context.Background(), tool, json.RawMessage(args))
	if err != nil {
		t.Fatalf("Call(%s): %v", tool, err)
	}
	var r echoResult
	if err := json.Unmarshal([]byte(text), &r); err != nil {
		t.Fatalf("echo result %q: %v", text, err)
	}
	return r
}

func TestLoadDisabled(t *testing.T) {
	c, err := Load("")
	if err != nil {
		t.Fatalf("Load empty: %v", err)
	}
	tools := c.Tools()
	if tools == nil || len(tools) != 0 {
		t.Fatalf("disabled Tools() = %#v, want non-nil empty", tools)
	}
	_, err = c.Call(context.Background(), "windows", nil)
	if err == nil || !strings.Contains(err.Error(), "not configured") {
		t.Fatalf("disabled Call error = %v, want not configured", err)
	}
	if err := c.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
}

func TestLoadErrors(t *testing.T) {
	validTool := `{"name":"t","upstream":"echo","description":"d","readOnly":true}`
	cases := map[string]string{
		"malformed":          `{`,
		"unknown top field":  `{"command":"/bin/x","args":[],"tools":[` + validTool + `],"shell":true}`,
		"unknown tool field": `{"command":"/bin/x","args":[],"tools":[{"name":"t","upstream":"echo","description":"d","shell":true}]}`,
		"empty command":      `{"command":"","args":[],"tools":[` + validTool + `]}`,
		"space command":      `{"command":" /bin/x","args":[],"tools":[` + validTool + `]}`,
		"newline command":    `{"command":"/bin/x\n","args":[],"tools":[` + validTool + `]}`,
		"nul arg":            `{"command":"/bin/x","args":["a\u0000b"],"tools":[` + validTool + `]}`,
		"empty tools":        `{"command":"/bin/x","args":[],"tools":[]}`,
		"duplicate name":     `{"command":"/bin/x","args":[],"tools":[` + validTool + `,` + validTool + `]}`,
		"bad name":           `{"command":"/bin/x","args":[],"tools":[{"name":"bad name","upstream":"echo","description":"d"}]}`,
		"long name":          `{"command":"/bin/x","args":[],"tools":[{"name":"` + strings.Repeat("a", 129) + `","upstream":"echo","description":"d"}]}`,
		"empty upstream":     `{"command":"/bin/x","args":[],"tools":[{"name":"t","upstream":"","description":"d"}]}`,
		"bad upstream":       `{"command":"/bin/x","args":[],"tools":[{"name":"t","upstream":"a/b","description":"d"}]}`,
		"no description":     `{"command":"/bin/x","args":[],"tools":[{"name":"t","upstream":"echo","description":"  "}]}`,
		"array schema":       `{"command":"/bin/x","args":[],"tools":[{"name":"t","upstream":"echo","description":"d","inputSchema":[]}]}`,
		"trailing data":      `{"command":"/bin/x","args":[],"tools":[` + validTool + `]}{}`,
		"null document":      `null`,
	}
	tools := []cfgTool{{Name: "t", Upstream: "echo", Description: "d"}}
	valid, err := json.Marshal(map[string]any{"command": "/bin/x", "tools": tools})
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "desktop.json")
	for name, body := range cases {
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {

			t.Fatal(err)
		}
		if c, err := Load(path); err == nil {
			t.Errorf("%s: Load succeeded (%+v), want error", name, c)
		}
	}
	if err := os.WriteFile(path, valid, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(path); err != nil {
		t.Errorf("valid config without args or readOnly rejected: %v", err)
	}
	if _, err := Load(filepath.Join(t.TempDir(), "missing.json")); err == nil {
		t.Error("missing file: Load succeeded, want error")
	}
}

func TestLoadRejectsOversizedConfig(t *testing.T) {
	path := filepath.Join(t.TempDir(), "big.json")
	if err := os.WriteFile(path, []byte(strings.Repeat(" ", maxConfigBytes+1)), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(path); err == nil || !strings.Contains(err.Error(), "exceeds") {
		t.Fatalf("Load oversized error = %v, want exceeds", err)
	}
}

func TestToolsShapeAndSchema(t *testing.T) {
	c, err := Load(writeConfig(t, stdTools(), ""))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	tools := c.Tools()
	if len(tools) != len(stdTools()) {
		t.Fatalf("len(Tools) = %d, want %d", len(tools), len(stdTools()))
	}
	first := tools[0]
	if first.Name != "desktop_echo" || first.Description != "Echo test tool." || !first.Computer || !first.ReadOnly {
		t.Fatalf("first tool = %+v", first)
	}
	second := tools[1]
	if second.Name != "desktop_free" || !second.Computer || second.ReadOnly {
		t.Fatalf("second tool = %+v, want Computer true ReadOnly false", second)
	}
	b, err := json.Marshal(tools[:2])
	if err != nil {
		t.Fatal(err)
	}
	want := `[{"name":"desktop_echo","description":"Echo test tool.","computer":true,"readOnly":true},{"name":"desktop_free","description":"Echo without a schema.","computer":true,"readOnly":false}]`
	if string(b) != want {
		t.Fatalf("tools JSON = %s, want %s", b, want)
	}
	schema := c.InputSchema("desktop_echo")
	if string(schema) != echoSchema {
		t.Fatalf("InputSchema = %s, want %s", schema, echoSchema)
	}
	if c.InputSchema("desktop_free") != nil || c.InputSchema("nope") != nil {
		t.Fatal("unexpected InputSchema for unconfigured schema or unknown tool")
	}
	tools[0].Name = "mutated"
	if c.Tools()[0].Name != "desktop_echo" {
		t.Fatal("Tools exposed internal slice")
	}
}

func TestConfigExampleLoads(t *testing.T) {
	c, err := Load("config.example.json")
	if err != nil {
		t.Fatalf("Load config.example.json: %v", err)
	}
	tools := c.Tools()
	if len(tools) == 0 {
		t.Fatal("config.example.json has no tools")
	}
	for _, tool := range tools {
		if !tool.Computer {
			t.Errorf("example tool %s Computer = false, want true", tool.Name)
		}
		if c.InputSchema(tool.Name) == nil {
			t.Errorf("example tool %s has no inputSchema", tool.Name)
		}
	}
}

func TestCallProtocolAndReuse(t *testing.T) {
	t.Setenv("MARVIN_TOKEN", "marvin-secret")
	t.Setenv("UNRELATED_SECRET", "other-secret")
	t.Setenv("DISPLAY", ":99")
	c := setup(t, "", nil)
	first := callEcho(t, c, "desktop_echo", `{"text":"hello","count":2}`)
	if first.PID <= 0 || first.Tool != "echo" || first.Calls != 1 || first.Inits != 1 {
		t.Fatalf("first echo = %+v", first)
	}
	if first.Arguments["text"] != "hello" || first.Arguments["count"] != float64(2) {
		t.Fatalf("forwarded arguments = %#v", first.Arguments)
	}
	if len(first.Tail) != 2 || first.Tail[0] != literalArg || first.Tail[1] != "" {
		t.Fatalf("literal argv tail = %#v, want [%q \"\"] (no shell)", first.Tail, literalArg)
	}
	if first.TokenSeen || first.SecretSeen {
		t.Fatalf("child env leaked secrets: tokenSeen=%v secretSeen=%v", first.TokenSeen, first.SecretSeen)
	}
	if first.Display != ":99" || !first.PathSet {
		t.Fatalf("child env lost desktop basics: display=%q pathSet=%v", first.Display, first.PathSet)
	}
	second := callEcho(t, c, "desktop_free", "")
	if second.PID != first.PID {
		t.Fatalf("pid changed between calls: %d -> %d", first.PID, second.PID)
	}
	if second.Calls != 2 || second.Inits != 1 {
		t.Fatalf("second echo = %+v, want reused initialized process", second)
	}
	if len(second.Arguments) != 0 {
		t.Fatalf("nil args forwarded as %#v, want {}", second.Arguments)
	}
	third := callEcho(t, c, "desktop_free", "null")
	if third.PID != first.PID || len(third.Arguments) != 0 {
		t.Fatalf("null args = %+v", third)
	}
	if _, err := c.Call(context.Background(), "no_such_tool", nil); err == nil || !strings.Contains(err.Error(), "not configured") {
		t.Fatalf("unknown tool error = %v", err)
	}
	if err := c.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	waitDead(t, first.PID)
	if _, err := c.Call(context.Background(), "desktop_free", nil); !errors.Is(err, errClosed) {
		t.Fatalf("Call after Close error = %v, want errClosed", err)
	}
}

func TestArgumentValidation(t *testing.T) {
	c := setup(t, "", nil)
	cases := []struct {
		name string
		tool string
		args string
	}{
		{"malformed", "desktop_free", `{`},
		{"array", "desktop_free", `[]`},
		{"string", "desktop_free", `"x"`},
		{"number", "desktop_free", `5`},
		{"trailing", "desktop_free", `{}{}`},
		{"required", "desktop_echo", `{}`},
		{"wrong type", "desktop_echo", `{"text":5}`},
		{"unknown field", "desktop_echo", `{"text":"hi","bogus":1}`},
		{"non integer", "desktop_echo", `{"text":"hi","count":1.5}`},
		{"below minimum", "desktop_echo", `{"text":"hi","count":-1}`},
		{"too large", "desktop_echo", `{"text":"` + strings.Repeat("a", maxArgsBytes) + `"}`},
		{"enum", "desktop_schema", `{"mode":"delete"}`},
		{"nested required", "desktop_schema", `{"items":[{}]}`},
		{"nested unknown", "desktop_schema", `{"items":[{"n":1,"x":2}]}`},
		{"nested type", "desktop_schema", `{"items":[{"n":"1"}]}`},
		{"max items", "desktop_schema", `{"items":[{"n":1},{"n":2},{"n":3}]}`},
		{"items type", "desktop_schema", `{"items":{}}`},
	}
	for _, tc := range cases {
		if text, err := c.Call(context.Background(), tc.tool, json.RawMessage(tc.args)); err == nil {
			t.Errorf("%s: Call succeeded with %q, want error", tc.name, text)
		}
	}
	// Validation failures must not start the server; valid calls still work.
	ok := callEcho(t, c, "desktop_schema", `{"mode":"read","items":[{"n":1}]}`)
	if ok.PID <= 0 || ok.Calls != 1 {
		t.Fatalf("valid complex call = %+v", ok)
	}
	ok = callEcho(t, c, "desktop_echo", `{"text":"hi","count":2}`)
	if ok.Arguments["text"] != "hi" || ok.Arguments["count"] != float64(2) {
		t.Fatalf("valid echo call = %+v", ok)
	}
}

func TestResultRenderingBounds(t *testing.T) {
	c := setup(t, "", nil)
	text, err := c.Call(context.Background(), "desktop_observe", nil)
	if err != nil {
		t.Fatalf("observe: %v", err)
	}
	want := "[image omitted]\ntree: button Save\n[image omitted]"
	if text != want {
		t.Fatalf("observe text = %q, want %q", text, want)
	}
	if strings.Contains(text, "cGl4ZWxz") || strings.Contains(text, "image/png") {
		t.Fatalf("image payload leaked: %q", text)
	}
	text, err = c.Call(context.Background(), "desktop_structured", nil)
	if err != nil {
		t.Fatalf("structured: %v", err)
	}
	if text != `{"count":2,"ok":true}` {
		t.Fatalf("structured text = %q", text)
	}
	text, err = c.Call(context.Background(), "desktop_longtext", nil)
	if err != nil {
		t.Fatalf("longtext: %v", err)
	}
	if len(text) > maxResultBytes+len("\n[output truncated]") {
		t.Fatalf("longtext length = %d, want bounded", len(text))
	}
	if !strings.HasSuffix(text, "\n[output truncated]") {
		t.Fatalf("longtext missing truncation marker")
	}
	before := callEcho(t, c, "desktop_free", "")
	_, err = c.Call(context.Background(), "desktop_huge", nil)
	if err == nil || !strings.Contains(err.Error(), "exceeded") {
		t.Fatalf("huge error = %v, want response bound error", err)
	}
	after := callEcho(t, c, "desktop_free", "")
	if after.PID == before.PID {
		t.Fatalf("session survived oversized response line (pid %d)", after.PID)
	}
}

func TestToolErrorKeepsSession(t *testing.T) {
	c := setup(t, "", nil)
	before := callEcho(t, c, "desktop_free", "")
	_, err := c.Call(context.Background(), "desktop_fail", nil)
	if err == nil || !strings.Contains(err.Error(), "accessibility tree unavailable") {
		t.Fatalf("tool isError = %v", err)
	}
	_, err = c.Call(context.Background(), "desktop_badupstream", nil)
	if err == nil || !strings.Contains(err.Error(), "desktop server error") {
		t.Fatalf("JSON-RPC error = %v", err)
	}
	_, err = c.Call(context.Background(), "desktop_badresult", json.RawMessage(`{"kind":"error_empty"}`))
	if err == nil || !strings.Contains(err.Error(), "desktop tool failed") {
		t.Fatalf("empty isError = %v", err)
	}
	after := callEcho(t, c, "desktop_free", "")
	if after.PID != before.PID {
		t.Fatalf("tool errors replaced the session: pid %d -> %d", before.PID, after.PID)
	}
}

func TestNotificationsAndServerRequest(t *testing.T) {
	c := setup(t, "", nil)
	first := callEcho(t, c, "desktop_noisy", `{"text":"x"}`)
	if first.PID <= 0 || first.Arguments["text"] != "x" {
		t.Fatalf("noisy echo = %+v", first)
	}
	text, err := c.Call(context.Background(), "desktop_ask", nil)
	if err != nil {
		t.Fatalf("ask: %v", err)
	}
	if text != "server request answered method_not_found=true" {
		t.Fatalf("ask text = %q", text)
	}
}

func TestCancellationAndRecovery(t *testing.T) {
	c := setup(t, "", nil)
	first := callEcho(t, c, "desktop_free", "")
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := c.Call(ctx, "desktop_slow", nil)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("slow timeout error = %v, want DeadlineExceeded", err)
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("cancelled call took %s, want prompt return", elapsed)
	}
	waitDead(t, first.PID)

	second := callEcho(t, c, "desktop_free", "")
	if second.PID == first.PID {
		t.Fatalf("process not restarted after timeout (pid %d)", second.PID)
	}

	ctx2, cancel2 := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := c.Call(ctx2, "desktop_slow", nil)
		done <- err
	}()
	time.Sleep(100 * time.Millisecond)
	cancel2()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("slow cancel error = %v, want Canceled", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("cancelled call did not return")
	}
	waitDead(t, second.PID)
	third := callEcho(t, c, "desktop_free", "")
	if third.PID == second.PID {
		t.Fatalf("process not restarted after cancel (pid %d)", third.PID)
	}
}

func TestSlowSuccessWithinDeadline(t *testing.T) {
	c := setup(t, "slow", nil)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	text, err := c.Call(ctx, "desktop_slow", nil)
	if err != nil {
		t.Fatalf("slow call: %v", err)
	}
	if !strings.Contains(text, `"tool":"slow"`) {
		t.Fatalf("slow text = %q", text)
	}
}

func TestServerCrashAndGarbageRecover(t *testing.T) {
	c := setup(t, "", nil)
	before := callEcho(t, c, "desktop_free", "")
	_, err := c.Call(context.Background(), "desktop_crash", nil)
	if err == nil || !strings.Contains(err.Error(), "desktop server closed its output") {
		t.Fatalf("crash error = %v, want closed output", err)
	}
	if strings.Contains(err.Error(), "fixture crash on purpose") || strings.Contains(err.Error(), "SUPERSECRET_STDERR_LEAK") || strings.Contains(err.Error(), "fixture") {
		t.Fatalf("crash error exposed process stderr: %v", err)
	}
	waitDead(t, before.PID)
	after := callEcho(t, c, "desktop_free", "")
	if after.PID == before.PID {
		t.Fatalf("process not restarted after crash (pid %d)", after.PID)
	}
	_, err = c.Call(context.Background(), "desktop_garbage", nil)
	if err == nil || !strings.Contains(err.Error(), "invalid JSON") {
		t.Fatalf("garbage error = %v, want invalid JSON", err)
	}
	recovered := callEcho(t, c, "desktop_free", "")
	if recovered.PID == after.PID {
		t.Fatalf("process not restarted after garbage output (pid %d)", recovered.PID)
	}
}

func TestConcurrentCallsSerialize(t *testing.T) {
	c := setup(t, "", nil)
	const n = 4
	var wg sync.WaitGroup
	errs := make(chan error, n)
	pids := make(chan int, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			text, err := c.Call(context.Background(), "desktop_free", nil)
			if err != nil {
				errs <- err
				return
			}
			var r echoResult
			if err := json.Unmarshal([]byte(text), &r); err != nil {
				errs <- err
				return
			}
			pids <- r.PID
		}()
	}
	wg.Wait()
	close(errs)
	close(pids)
	for err := range errs {
		t.Fatalf("concurrent call error: %v", err)
	}
	count := 0
	var pid int
	for p := range pids {
		count++
		if pid == 0 {
			pid = p
		} else if p != pid {
			t.Fatalf("concurrent calls used multiple processes: %d and %d", pid, p)
		}
	}
	if count != n {
		t.Fatalf("concurrent results = %d, want %d", count, n)
	}
	last := callEcho(t, c, "desktop_free", "")
	if last.Calls != n+1 {
		t.Fatalf("total calls = %d, want %d", last.Calls, n+1)
	}
}

func setRequestTimeout(t *testing.T, d time.Duration) {
	t.Helper()
	old := requestTimeout
	requestTimeout = d
	t.Cleanup(func() { requestTimeout = old })
}

func TestInitializeValidation(t *testing.T) {
	badModes := []string{"init-badversion", "init-noversion", "init-nocaps", "init-notools", "init-nullcaps", "init-null"}
	for _, mode := range badModes {
		c := setup(t, mode, nil)
		_, err := c.Call(context.Background(), "desktop_free", nil)
		if err == nil || !strings.Contains(err.Error(), "initialize") {
			t.Errorf("%s: Call error = %v, want initialize error", mode, err)
		}
	}
	c := setup(t, "init-old", nil)
	r := callEcho(t, c, "desktop_free", "")
	if r.PID <= 0 {
		t.Fatalf("supported older protocol version rejected: %+v", r)
	}
}

func TestHandshakeTimeout(t *testing.T) {
	setRequestTimeout(t, 150*time.Millisecond)
	c := setup(t, "init-hang", nil)
	start := time.Now()
	_, err := c.Call(context.Background(), "desktop_free", nil)
	if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "initialize") {
		t.Fatalf("init hang error = %v, want initialize deadline", err)
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("init hang took %s, want prompt timeout", elapsed)
	}
}

func TestWriteTimeout(t *testing.T) {
	setRequestTimeout(t, 150*time.Millisecond)
	big := json.RawMessage(`{"pad":"` + strings.Repeat("a", 240000) + `"}`)
	c := setup(t, "stop_reading", nil)
	start := time.Now()
	_, err := c.Call(context.Background(), "desktop_free", big)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("blocked write error = %v, want DeadlineExceeded", err)
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("blocked write took %s, want prompt timeout", elapsed)
	}

	setRequestTimeout(t, 5*time.Second)
	c2 := setup(t, "stop_reading", nil)
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	start = time.Now()
	_, err = c2.Call(ctx, "desktop_free", big)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("caller deadline on blocked write = %v, want DeadlineExceeded", err)
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("caller deadline on blocked write took %s, want prompt return", elapsed)
	}
}

func TestCallResultValidation(t *testing.T) {
	c := setup(t, "", nil)
	kinds := []string{
		"null_result", "missing_result", "null_content", "missing_content", "bad_content_type",
		"bad_block", "null_block", "bad_text_block", "null_text", "empty_content", "image_only",
		"bad_image", "missing_type", "bad_structured", "bad_structured_array", "bad_iserror",
		"iserror_null", "content_null_entry", "content_mixed_null",
		"error_no_content", "empty_text",
	}
	for _, kind := range kinds {
		args := json.RawMessage(`{"kind":"` + kind + `"}`)
		text, err := c.Call(context.Background(), "desktop_badresult", args)
		if err == nil {
			t.Errorf("%s: Call succeeded with %q, want error", kind, text)
			continue
		}
		if strings.Contains(err.Error(), "cGl4ZWxz") || strings.Contains(err.Error(), "SUPERSECRET") {
			t.Errorf("%s: error leaked payload: %v", kind, err)
		}
	}
	after := callEcho(t, c, "desktop_free", "")
	if after.PID <= 0 {
		t.Fatalf("client did not recover after malformed results: %+v", after)
	}
}

func TestCloseStopsChildAndRejectsCalls(t *testing.T) {
	c := setup(t, "", nil)
	first := callEcho(t, c, "desktop_free", "")
	if err := c.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	waitDead(t, first.PID)
	if _, err := c.Call(context.Background(), "desktop_free", nil); !errors.Is(err, errClosed) {
		t.Fatalf("Call after Close error = %v, want errClosed", err)
	}
	if err := c.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}
}

func TestQueuedCallHonorsDeadlineWithoutDisruptingSession(t *testing.T) {
	c := setup(t, "", nil)
	marker := filepath.Join(t.TempDir(), "delay-start")
	args, err := json.Marshal(map[string]any{"path": marker, "ms": 600})
	if err != nil {
		t.Fatal(err)
	}
	type outcome struct {
		text string
		err  error
	}
	firstDone := make(chan outcome, 1)
	go func() {
		text, err := c.Call(context.Background(), "desktop_delay", args)
		firstDone <- outcome{text: text, err: err}
	}()
	waitForFile(t, marker)

	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err = c.Call(ctx, "desktop_free", nil)
	elapsed := time.Since(start)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("queued call error = %v, want DeadlineExceeded", err)
	}
	if elapsed > 300*time.Millisecond {
		t.Fatalf("queued call waited %s, want prompt cancellation", elapsed)
	}

	first := <-firstDone
	if first.err != nil {
		t.Fatalf("first call: %v", first.err)
	}
	var r echoResult
	if err := json.Unmarshal([]byte(first.text), &r); err != nil {
		t.Fatalf("delay result %q: %v", first.text, err)
	}
	if r.PID <= 0 || r.Calls != 1 || r.Inits != 1 {
		t.Fatalf("delay result = %+v", r)
	}
	after := callEcho(t, c, "desktop_free", "")
	if after.PID != r.PID {
		t.Fatalf("queued cancellation replaced session: pid %d -> %d", r.PID, after.PID)
	}
	if after.Calls != 2 || after.Inits != 1 {
		t.Fatalf("after queued cancellation = %+v, want reused session", after)
	}
}

func TestIdleExitRestartsFreshSessionBeforeDispatch(t *testing.T) {
	c := setup(t, "", nil)
	first := callEcho(t, c, "desktop_free", "")
	proc, err := os.FindProcess(first.PID)
	if err != nil {
		t.Fatalf("FindProcess(%d): %v", first.PID, err)
	}
	if err := proc.Kill(); err != nil {
		t.Fatalf("kill idle child %d: %v", first.PID, err)
	}
	waitDead(t, first.PID)
	time.Sleep(20 * time.Millisecond)

	second := callEcho(t, c, "desktop_free", "")
	if second.PID == first.PID {
		t.Fatalf("idle exit reused dead pid %d", first.PID)
	}
	if second.Calls != 1 || second.Inits != 1 {
		t.Fatalf("restarted session = %+v, want fresh process", second)
	}
}

func TestDispatchFailureDoesNotRetry(t *testing.T) {
	c := setup(t, "", nil)
	marker := filepath.Join(t.TempDir(), "dispatch")
	args, err := json.Marshal(map[string]any{"path": marker})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Call(context.Background(), "desktop_dispatch_die", args); err == nil {
		t.Fatal("dispatch failure Call succeeded, want error")
	}
	data, err := os.ReadFile(marker)
	if err != nil {
		t.Fatalf("read dispatch marker: %v", err)
	}
	fields := strings.Fields(string(data))
	if len(fields) != 1 {
		t.Fatalf("dispatched %d times (%q), want once", len(fields), data)
	}
	pid, err := strconv.Atoi(fields[0])
	if err != nil {
		t.Fatalf("dispatch marker pid: %v", err)
	}
	waitDead(t, pid)

	next := callEcho(t, c, "desktop_free", "")
	if next.PID == pid {
		t.Fatalf("session did not restart after dispatch failure (pid %d)", pid)
	}
	if next.Calls != 1 || next.Inits != 1 {
		t.Fatalf("fresh session = %+v", next)
	}
}

func TestStructuredContentPreservedWithoutMeaningfulText(t *testing.T) {
	c := setup(t, "", nil)
	cases := []struct {
		kind string
		want string
	}{
		{"image", "[image omitted]\n{\"count\":12}"},
		{"audio", "[audio omitted]\n{\"count\":12}"},
		{"whitespace", `{"count":12}`},
		{"mixed", "tree\n[image omitted]"},
	}
	for _, tc := range cases {
		args := json.RawMessage(`{"kind":"` + tc.kind + `"}`)
		text, err := c.Call(context.Background(), "desktop_structured_image", args)
		if err != nil {
			t.Fatalf("%s: Call: %v", tc.kind, err)
		}
		if text != tc.want {
			t.Errorf("%s: text = %q, want %q", tc.kind, text, tc.want)
		}
		if strings.Contains(text, "cGl4ZWxz") || strings.Contains(text, "YXVkaW8=") {
			t.Errorf("%s: payload leaked in %q", tc.kind, text)
		}
	}
}

func waitForFile(t *testing.T, path string) []byte {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if data, err := os.ReadFile(path); err == nil && len(data) > 0 {
			return data
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("file %s was not created", path)
	return nil
}

func waitDead(t *testing.T, pid int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if !processAlive(pid) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("process %d still alive", pid)
}

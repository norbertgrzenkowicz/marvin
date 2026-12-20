package host

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	sesA     = "ses_aaaaaaaaaaaaaaaaaaaaaaaaaa"
	sesB     = "ses_bbbbbbbbbbbbbbbbbbbbbbbbbb"
	sesOwn   = "ses_own00000000000000000000000"
	sesOther = "ses_cccccccccccccccccccccccccc"
	blkA     = "block:11111111-2222-3333-4444-555555555555"
	blkB     = "block:66666666-7777-8888-9999-aaaaaaaaaaaa"
	blkOwn   = "block:00000000-0000-0000-0000-000000000000"
	rexS1    = "session:aaaaaaaa-1111-2222-3333-444444444444"
	rexS2    = "session:bbbbbbbb-1111-2222-3333-444444444444"
)

const logArgsFunc = `log_args() {
  {
    printf 'CALL\n'
    for arg in "$@"; do printf 'ARG:%s\n' "$arg"; done
  } >> "$FIXTURE_LOG"
}`

const defaultOpencodeFixture = `if [ "$1" = api ] && [ "$2" = get ]; then
  case "$3" in
    /api/session|/api/session\?*) printf '%s\n' "$FIXTURE_SESSIONS" ;;
    /api/session/active) printf '%s\n' "$FIXTURE_ACTIVE" ;;
    /api/session/*/message|/api/session/*/message\?*) printf '%s\n' "$FIXTURE_MESSAGES" ;;
    /api/session/*) printf '%s\n' "$FIXTURE_SESSION_INFO" ;;
    *) printf 'unexpected GET %s\n' "$3" >&2; exit 2 ;;
  esac
  exit 0
fi
if [ "$1" = api ] && [ "$2" = post ]; then
  printf '%s\n' "$FIXTURE_POST_RESPONSE"
  exit 0
fi
printf 'unexpected args: %s\n' "$*" >&2
exit 2`

const defaultRexFixture = `if [ "$1" = ls ]; then
  printf '%s\n' "$FIXTURE_REX_SESSIONS"
  exit 0
fi
if [ "$1" = block ] && [ "$2" = ls ]; then
  if [ "$4" = "$FIXTURE_REX_S1" ]; then
    printf '%s\n' "$FIXTURE_REX_BLOCKS_1"
  else
    printf '%s\n' "$FIXTURE_REX_BLOCKS_2"
  fi
  exit 0
fi
printf 'unexpected args: %s\n' "$*" >&2
exit 2`

func writeFixture(t *testing.T, dir, name, body string) {
	t.Helper()
	script := "#!/bin/sh\n" + logArgsFunc + "\nlog_args \"$@\"\n" + body + "\n"
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
}

func newFixture(t *testing.T, opencodeBody, rexBody string) string {
	t.Helper()
	dir := t.TempDir()
	logPath := filepath.Join(dir, "calls.log")
	t.Setenv("FIXTURE_LOG", logPath)
	if opencodeBody != "" {
		writeFixture(t, dir, "opencode", opencodeBody)
	}
	if rexBody != "" {
		writeFixture(t, dir, "rex", rexBody)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return dir
}

func readCalls(t *testing.T, dir string) [][]string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(dir, "calls.log"))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	var calls [][]string
	var current []string
	for _, line := range strings.Split(string(data), "\n") {
		switch {
		case line == "CALL":
			if current != nil {
				calls = append(calls, current)
			}
			current = []string{}
		case strings.HasPrefix(line, "ARG:"):
			current = append(current, strings.TrimPrefix(line, "ARG:"))
		}
	}
	if current != nil {
		calls = append(calls, current)
	}
	return calls
}

type manualContext struct {
	done chan struct{}
	once sync.Once
	err  error
}

func newManualContext() *manualContext {
	return &manualContext{done: make(chan struct{})}
}

func (c *manualContext) Deadline() (time.Time, bool) { return time.Time{}, false }
func (c *manualContext) Done() <-chan struct{}       { return c.done }
func (c *manualContext) Value(any) any               { return nil }

func (c *manualContext) Err() error {
	select {
	case <-c.done:
		return c.err
	default:
		return nil
	}
}

func (c *manualContext) stop(err error) {
	c.once.Do(func() {
		c.err = err
		close(c.done)
	})
}

type runOutcome struct {
	out string
	err error
}

func waitForMarker(t *testing.T, marker string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		if _, err := os.Stat(marker); err == nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("fixture did not reach active phase marker %s", marker)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func runUntilActiveThenStop(t *testing.T, marker string, stopErr error, command string) (string, error) {
	t.Helper()
	ctx := newManualContext()
	defer ctx.stop(context.Canceled)
	done := make(chan runOutcome, 1)
	go func() {
		out, err := Run(ctx, command)
		done <- runOutcome{out: out, err: err}
	}()
	waitForMarker(t, marker)
	ctx.stop(stopErr)
	select {
	case res := <-done:
		return res.out, res.err
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after fixture cancellation")
		return "", nil
	}
}

func assertCall(t *testing.T, calls [][]string, index int, want ...string) {
	t.Helper()
	if index >= len(calls) {
		t.Fatalf("call %d missing; got %#v", index, calls)
	}
	got := calls[index]
	if len(got) != len(want) {
		t.Fatalf("call %d = %#v, want %#v", index, got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("call %d arg %d = %q, want %q (full %#v)", index, i, got[i], want[i], got)
		}
	}
}

func TestCommandsListsUsage(t *testing.T) {
	lines := Commands()
	if len(lines) != 8 {
		t.Fatalf("Commands() returned %d lines, want 8: %#v", len(lines), lines)
	}
	joined := strings.Join(lines, "\n")
	for _, want := range []string{
		"/sessions", "/session <", "/message <",
		"/rex", "/capture <", "/send <",
		"/terminal <", "/close <", "MARVIN_REX_SESSION", "MARVIN_SESSIONS", "MARVIN_BLOCKS",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("Commands() missing %q: %s", want, joined)
		}
	}
}

func TestSessionsShowsRunningWorkAndSummarizesFinishedHelpers(t *testing.T) {
	newFixture(t, defaultOpencodeFixture, "")
	t.Setenv("OPENCODE_SESSION_ID", sesOwn)
	t.Setenv("FIXTURE_SESSIONS", fmt.Sprintf(`{"data":[
		{"id":%q,"title":"Compile app","outcome":"succeeded","time":{"updated":30}},
		{"id":%q,"title":"Audit code","parentID":%q,"outcome":"succeeded","time":{"updated":31}},
		{"id":%q,"title":"Check microphone","parentID":%q,"time":{"updated":2}},
		{"id":%q,"title":"Own work"}
	]}`, sesA, sesB, sesA, sesOther, sesA, sesOwn))
	t.Setenv("FIXTURE_ACTIVE", fmt.Sprintf(`{"data":{%q:{"type":"running"}}}`, sesOther))
	out, err := Run(t.Context(), "/sessions")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"OpenCode", "Check microphone", "Compile app", "1 background task", "/sessions ids"} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q in %s", want, out)
		}
	}
	if strings.Contains(out, "ses_") || strings.Contains(out, "Own work") || strings.Contains(out, "Audit code") ||
		strings.Index(out, "Check microphone") > strings.Index(out, "Compile app") {
		t.Fatalf("unexpected summary: %s", out)
	}
	details, err := Run(t.Context(), "/sessions ids")
	if err != nil || !strings.Contains(details, sesB) || !strings.Contains(details, "Audit code") || strings.Contains(details, sesOwn) {
		t.Fatalf("details: %s, %v", details, err)
	}
}

func TestSessionsListsProjectWithStatusAndExcludesOwn(t *testing.T) {
	fixture := newFixture(t, defaultOpencodeFixture, "")
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("OPENCODE_SESSION_ID", sesOwn)
	sessions := fmt.Sprintf(`{"data":[
		{"id":%q,"title":"Alpha work","time":{"created":1,"updated":30},"location":{"directory":%q}},
		{"id":%q,"title":"Beta failed","outcome":"failed","time":{"created":1,"updated":20},"location":{"directory":%q}},
		{"id":%q,"title":"Own work","time":{"created":1,"updated":40},"location":{"directory":%q}},
		{"id":%q,"title":"Other project","time":{"created":1,"updated":50},"location":{"directory":"/elsewhere"}}
	]}`, sesA, cwd, sesB, cwd, sesOwn, cwd, sesOther)
	active := fmt.Sprintf(`{"data":{%q:{"type":"running"}}}`, sesA)
	t.Setenv("FIXTURE_SESSIONS", sessions)
	t.Setenv("FIXTURE_ACTIVE", active)

	out, err := Run(context.Background(), "  /sessions ids  ")
	if err != nil {
		t.Fatalf("Run(/sessions) error: %v", err)
	}
	for _, want := range []string{sesA, "running", "Alpha work", sesB, "idle (failed)", "Beta failed"} {
		if !strings.Contains(out, want) {
			t.Errorf("output missing %q:\n%s", want, out)
		}
	}
	for _, unwanted := range []string{sesOwn, "Own work", sesOther, "Other project"} {
		if strings.Contains(out, unwanted) {
			t.Errorf("output contains excluded %q:\n%s", unwanted, out)
		}
	}
	calls := readCalls(t, fixture)
	if len(calls) != 2 {
		t.Fatalf("got %d calls, want 2: %#v", len(calls), calls)
	}
	assertCall(t, calls, 0, "api", "get", "/api/session?location[directory]="+url.QueryEscape(cwd)+
		"&directory="+url.QueryEscape(cwd)+"&limit=50&archived=false")
	assertCall(t, calls, 1, "api", "get", "/api/session/active")
}

func TestSessionsRetainsEvidenceBeyondTheChatSummary(t *testing.T) {
	newFixture(t, defaultOpencodeFixture, "")
	t.Setenv("FIXTURE_ACTIVE", `{"data":{}}`)
	t.Setenv("FIXTURE_SESSIONS", fmt.Sprintf(`{"data":[
		{"id":%q,"title":"Wydanie","outcome":"succeeded"},
		{"id":%q,"parentID":%q,"title":"Kontrola token=private","outcome":"succeeded"}
	]}`, sesA, sesB, sesA))
	text, evidence, err := Chat(t.Context(), "/sessions", "pl-PL")
	if err != nil || !strings.Contains(text, "Wydanie") || !strings.Contains(text, "w tle: 1") ||
		strings.Contains(text, sesB) || !strings.Contains(evidence, sesB) || strings.Contains(evidence, "private") {
		t.Fatalf("summary %q, evidence %q, err %v", text, evidence, err)
	}
}

func TestSessionsShowsWhenMoreThanSixAreRunning(t *testing.T) {
	var sessions, active []string
	for i := range 7 {
		sessions = append(sessions, fmt.Sprintf(`{"id":"ses_000%d","title":"Task %d"}`, i, i))
		active = append(active, fmt.Sprintf(`"ses_000%d":{"type":"running"}`, i))
	}
	newFixture(t, defaultOpencodeFixture, "")
	t.Setenv("FIXTURE_SESSIONS", "["+strings.Join(sessions, ",")+"]")
	t.Setenv("FIXTURE_ACTIVE", "{"+strings.Join(active, ",")+"}")
	text, _, err := Chat(t.Context(), "/sessions", "en-US")
	if err != nil || !strings.Contains(text, "7 running") || !strings.Contains(text, "1 more session\n") {
		t.Fatalf("hidden running work: %q, %v", text, err)
	}
}

func TestSessionsIDsIncludesRunningWorkAtEndOfFullPage(t *testing.T) {
	newFixture(t, defaultOpencodeFixture, "")
	var rows []string
	for i := range 50 {
		rows = append(rows, fmt.Sprintf(`{"id":"ses_%026d","title":"%s %d","time":{"updated":%d}}`, i, strings.Repeat("X", 88), i, 50-i))
	}
	last := "ses_00000000000000000000000049"
	t.Setenv("FIXTURE_SESSIONS", "["+strings.Join(rows, ",")+"]")
	t.Setenv("FIXTURE_ACTIVE", fmt.Sprintf(`{"data":{%q:{"type":"running"}}}`, last))
	text, evidence, err := Chat(t.Context(), "/sessions ids", "en-US")
	if err != nil || !strings.Contains(text, last) || strings.Count(text, "ses_") != 50 || text != evidence {
		t.Fatalf("missing ID on full page: %d IDs returned, %v", strings.Count(text, "ses_"), err)
	}
}

func TestSessionsRedactsFieldsWithoutConsumingTheFollowingID(t *testing.T) {
	newFixture(t, defaultOpencodeFixture, "")
	t.Setenv("FIXTURE_ACTIVE", `{"data":{}}`)
	t.Setenv("FIXTURE_SESSIONS", fmt.Sprintf(`{"data":[
		{"id":%q,"title":"Replace token:"},
		{"id":%q,"title":"deploy password=private","outcome":"failed\nsecret=hidden"},
		{"id":"invalid token=invalid-id","title":"Invalid row"}
	]}`, sesA, sesB))
	out, evidence, err := Chat(t.Context(), "/sessions ids", "en-US")
	if err != nil || out != evidence || !strings.Contains(evidence, sesB) ||
		strings.Contains(evidence, "private") || strings.Contains(evidence, "hidden") || strings.Contains(evidence, "Invalid row") {
		t.Fatalf("unexpected details: %q, %v", evidence, err)
	}
}

func TestSessionsNoProjects(t *testing.T) {
	fixture := newFixture(t, defaultOpencodeFixture, "")
	t.Setenv("FIXTURE_SESSIONS", `{"data":[]}`)
	t.Setenv("FIXTURE_ACTIVE", `{"data":{}}`)
	out, err := Run(context.Background(), "/sessions")
	if err != nil {
		t.Fatalf("Run(/sessions) error: %v", err)
	}
	if !strings.Contains(out, "No OpenCode sessions") {
		t.Fatalf("unexpected output: %q", out)
	}
	if len(readCalls(t, fixture)) != 2 {
		t.Fatalf("unexpected calls: %#v", readCalls(t, fixture))
	}
}

func TestSessionShowsStatusAndLatestAssistantMessage(t *testing.T) {
	fixture := newFixture(t, defaultOpencodeFixture, "")
	t.Setenv("OPENCODE_SESSION_ID", sesOwn)
	t.Setenv("MARVIN_SESSIONS", sesA+", "+sesOwn)
	t.Setenv("FIXTURE_SESSION_INFO", fmt.Sprintf(`{"data":{"id":%q,"title":"Alpha work","outcome":"succeeded","time":{"created":1,"updated":9}}}`, sesA))
	t.Setenv("FIXTURE_ACTIVE", fmt.Sprintf(`{"data":{%q:{"type":"running"}}}`, sesA))
	t.Setenv("FIXTURE_MESSAGES", fmt.Sprintf(`{"data":[
		{"id":"m3","type":"assistant","time":{"created":30},"content":[
			{"type":"reasoning","text":"hidden reasoning"},
			{"type":"text","text":"Final answer token=SUPERSECRET123"},
			{"type":"text","text":"second part"}
		]},
		{"id":"m2","type":"user","time":{"created":20},"text":"question"},
		{"id":"m1","type":"idle","time":{"created":10},"outcome":"succeeded"}
	]}`))

	out, err := Run(context.Background(), "/session "+sesA)
	if err != nil {
		t.Fatalf("Run(/session) error: %v", err)
	}
	for _, want := range []string{"status: running", "title: Alpha work", "latest (assistant):", "Final answer", "second part"} {
		if !strings.Contains(out, want) {
			t.Errorf("output missing %q:\n%s", want, out)
		}
	}
	for _, unwanted := range []string{"hidden reasoning", "SUPERSECRET123"} {
		if strings.Contains(out, unwanted) {
			t.Errorf("output leaked %q:\n%s", unwanted, out)
		}
	}
	calls := readCalls(t, fixture)
	if len(calls) != 3 {
		t.Fatalf("got %d calls, want 3: %#v", len(calls), calls)
	}
	assertCall(t, calls, 0, "api", "get", "/api/session/"+sesA)
	assertCall(t, calls, 1, "api", "get", "/api/session/active")
	assertCall(t, calls, 2, "api", "get", "/api/session/"+sesA+"/message?limit=20&order=desc")
}

func TestSessionIdleFailedShowsOutcomeErrorAndLatestText(t *testing.T) {
	newFixture(t, defaultOpencodeFixture, "")
	t.Setenv("MARVIN_SESSIONS", sesA)
	t.Setenv("FIXTURE_SESSION_INFO", fmt.Sprintf(`{"data":{"id":%q,"title":"Alpha","outcome":"failed","time":{"created":1,"updated":9}}}`, sesA))
	t.Setenv("FIXTURE_ACTIVE", `{"data":{}}`)
	t.Setenv("FIXTURE_MESSAGES", `{"data":[
		{"id":"m3","type":"idle","time":{"created":30},"outcome":"failed","error":{"type":"ProviderError","message":"upstream failed sk-abcdefghijk12345"}},
		{"id":"m2","type":"assistant","time":{"created":20},"content":[{"type":"text","text":"partial answer"}]},
		{"id":"m1","type":"user","time":{"created":10},"text":"please do it"}
	]}`)

	out, err := Run(context.Background(), "/session "+sesA)
	if err != nil {
		t.Fatalf("Run(/session) error: %v", err)
	}
	for _, want := range []string{"status: idle (failed)", "partial answer", "upstream failed"} {
		if !strings.Contains(out, want) {
			t.Errorf("output missing %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "sk-abcdefghijk12345") {
		t.Errorf("output leaked credential:\n%s", out)
	}
}

func TestSessionDeniedTargets(t *testing.T) {
	cases := []struct {
		name       string
		allow      string
		own        string
		command    string
		errContain string
	}{
		{"not allowlisted", sesA, "", "/session " + sesB, "MARVIN_SESSIONS"},
		{"allowlist unset", "", "", "/session " + sesA, "MARVIN_SESSIONS"},
		{"own session", sesOwn, sesOwn, "/session " + sesOwn, "own OpenCode session"},
		{"short label", sesA, "", "/session build", "invalid OpenCode session ID"},
		{"short prefix", sesA, "", "/session ses_ab", "invalid OpenCode session ID"},
		{"flag injection", sesA, "", "/session --server", "invalid OpenCode session ID"},
		{"path traversal", sesA, "", "/session ses_../../x", "invalid OpenCode session ID"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fixture := newFixture(t, defaultOpencodeFixture, "")
			if tc.allow != "" {
				t.Setenv("MARVIN_SESSIONS", tc.allow)
			}
			if tc.own != "" {
				t.Setenv("OPENCODE_SESSION_ID", tc.own)
			}
			out, err := Run(context.Background(), tc.command)
			if err == nil {
				t.Fatalf("expected error, got output %q", out)
			}
			if out != "" {
				t.Errorf("error should return empty output, got %q", out)
			}
			if !strings.Contains(err.Error(), tc.errContain) {
				t.Errorf("error %q missing %q", err, tc.errContain)
			}
			if calls := readCalls(t, fixture); len(calls) != 0 {
				t.Errorf("CLI was invoked for denied target: %#v", calls)
			}
			assertPlainBoundedError(t, err)
		})
	}
}

func TestMessageSendsJSONPromptWithoutShellInterpolation(t *testing.T) {
	fixture := newFixture(t, defaultOpencodeFixture, "")
	t.Setenv("OPENCODE_SESSION_ID", sesOwn)
	t.Setenv("MARVIN_SESSIONS", sesA)
	t.Setenv("FIXTURE_POST_RESPONSE", fmt.Sprintf(`{"data":{"id":"msg_1","sessionID":%q,"time":{"created":1},"type":"user","payload":{"text":"-n hello \"quoted\" $HOME; echo pwn"},"delivery":"steer"}}`, sesA))
	text := `-n hello "quoted" $HOME; echo pwn`
	out, err := Run(context.Background(), "/message "+sesA+" "+text)
	if err != nil {
		t.Fatalf("Run(/message) error: %v", err)
	}
	for _, want := range []string{"Message queued", sesA, "msg_1"} {
		if !strings.Contains(out, want) {
			t.Fatalf("unexpected output %q missing %q", out, want)
		}
	}
	calls := readCalls(t, fixture)
	if len(calls) != 1 {
		t.Fatalf("got %d calls, want 1: %#v", len(calls), calls)
	}
	assertCall(t, calls, 0, "api", "post", "/api/session/"+sesA+"/prompt",
		"--data", `{"text":"-n hello \"quoted\" $HOME; echo pwn"}`)
}

func TestMessageResponseAcknowledgmentAndStructuredFailures(t *testing.T) {
	cases := []struct {
		name       string
		response   string
		want       []string
		notWant    []string
		wantOutput string
	}{
		{
			name:       "valid queue ack",
			response:   fmt.Sprintf(`{"data":{"id":"msg_2","sessionID":%q,"time":{"created":1},"type":"user","payload":{"text":"hi"},"delivery":"queue"}}`, sesA),
			wantOutput: "Message queued for " + sesA + " (message msg_2).",
		},
		{
			name:     "top level structured failure",
			response: `{"_tag":"ConflictError","message":"Prompt conflict: msg_1"}`,
			want:     []string{"opencode rejected message", "Prompt conflict"},
			notWant:  []string{"delivery uncertain"},
		},
		{
			name:     "nested structured failure",
			response: fmt.Sprintf(`{"data":{"_tag":"SessionNotFoundError","message":"Session not found: %s"}}`, sesA),
			want:     []string{"opencode rejected message", "Session not found"},
			notWant:  []string{"delivery uncertain"},
		},
		{
			name:     "error object failure",
			response: `{"error":{"message":"upstream unavailable"}}`,
			want:     []string{"opencode rejected message", "upstream unavailable"},
			notWant:  []string{"delivery uncertain"},
		},
		{
			name:     "empty response",
			response: ``,
			want:     []string{"delivery uncertain", "may have been queued"},
		},
		{
			name:     "wrong type ack",
			response: fmt.Sprintf(`{"data":{"id":"msg_1","sessionID":%q,"type":"assistant","delivery":"steer"}}`, sesA),
			want:     []string{"delivery uncertain", "may have been queued"},
		},
		{
			name:     "wrong session ack",
			response: fmt.Sprintf(`{"data":{"id":"msg_1","sessionID":%q,"type":"user","delivery":"steer"}}`, sesB),
			want:     []string{"delivery uncertain", "may have been queued"},
		},
		{
			name:     "malformed response",
			response: `not json`,
			want:     []string{"delivery uncertain", "may have been queued"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fixture := newFixture(t, defaultOpencodeFixture, "")
			t.Setenv("MARVIN_SESSIONS", sesA)
			t.Setenv("FIXTURE_POST_RESPONSE", tc.response)
			out, err := Run(context.Background(), "/message "+sesA+" hi")
			if tc.wantOutput != "" {
				if err != nil {
					t.Fatalf("Run(/message) error: %v", err)
				}
				if out != tc.wantOutput {
					t.Fatalf("output = %q, want %q", out, tc.wantOutput)
				}
			} else {
				if err == nil {
					t.Fatalf("expected error, got %q", out)
				}
				for _, want := range tc.want {
					if !strings.Contains(err.Error(), want) {
						t.Errorf("error %q missing %q", err, want)
					}
				}
				for _, notWant := range tc.notWant {
					if strings.Contains(err.Error(), notWant) {
						t.Errorf("error %q unexpectedly contains %q", err, notWant)
					}
				}
				assertPlainBoundedError(t, err)
			}
			if len(readCalls(t, fixture)) != 1 {
				t.Fatalf("unexpected calls: %#v", readCalls(t, fixture))
			}
		})
	}
}

func TestMessageTimeoutReportsUncertainOutcome(t *testing.T) {
	fixture := newFixture(t, `: > "$FIXTURE_MARKER"
sleep 30`, "")
	marker := filepath.Join(fixture, "active.marker")
	t.Setenv("FIXTURE_MARKER", marker)
	t.Setenv("MARVIN_SESSIONS", sesA)
	out, err := runUntilActiveThenStop(t, marker, context.DeadlineExceeded, "/message "+sesA+" hello")
	if err == nil {
		t.Fatalf("expected timeout error, got %q", out)
	}
	for _, want := range []string{"delivery uncertain", "may have been queued", "timed out"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q missing %q", err, want)
		}
	}
	if calls := readCalls(t, fixture); len(calls) != 1 {
		t.Errorf("unexpected calls: %#v", calls)
	}
	assertPlainBoundedError(t, err)
}

func TestMessageCanceledReportsUncertainOutcome(t *testing.T) {
	fixture := newFixture(t, `: > "$FIXTURE_MARKER"
sleep 30`, "")
	marker := filepath.Join(fixture, "active.marker")
	t.Setenv("FIXTURE_MARKER", marker)
	t.Setenv("MARVIN_SESSIONS", sesA)
	out, err := runUntilActiveThenStop(t, marker, context.Canceled, "/message "+sesA+" hello")
	if err == nil {
		t.Fatalf("expected cancellation error, got %q", out)
	}
	for _, want := range []string{"delivery uncertain", "may have been queued", "canceled"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q missing %q", err, want)
		}
	}
	if calls := readCalls(t, fixture); len(calls) != 1 {
		t.Errorf("unexpected calls: %#v", calls)
	}
	assertPlainBoundedError(t, err)
}

func TestMessageDeniedAndInvalid(t *testing.T) {
	cases := []struct {
		name       string
		allow      string
		own        string
		command    string
		errContain string
	}{
		{"not allowlisted", sesA, "", "/message " + sesB + " hi", "MARVIN_SESSIONS"},
		{"own session", sesOwn, sesOwn, "/message " + sesOwn + " hi", "own OpenCode session"},
		{"malformed id", sesA, "", "/message ../../etc/passwd hi", "invalid OpenCode session ID"},
		{"missing text", sesA, "", "/message " + sesA, "usage: /message"},
		{"message too long", sesA, "", "/message " + sesA + " " + strings.Repeat("x", maxMessageRunes+1), "too long"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fixture := newFixture(t, defaultOpencodeFixture, "")
			if tc.allow != "" {
				t.Setenv("MARVIN_SESSIONS", tc.allow)
			}
			if tc.own != "" {
				t.Setenv("OPENCODE_SESSION_ID", tc.own)
			}
			out, err := Run(context.Background(), tc.command)
			if err == nil {
				t.Fatalf("expected error, got %q", out)
			}
			if !strings.Contains(err.Error(), tc.errContain) {
				t.Errorf("error %q missing %q", err, tc.errContain)
			}
			if calls := readCalls(t, fixture); len(calls) != 0 {
				t.Errorf("CLI invoked: %#v", calls)
			}
			assertPlainBoundedError(t, err)
		})
	}
}

func TestCLIErrorIsBoundedRedactedPlainText(t *testing.T) {
	body := `printf '\033[31mupstream 503 Authorization: Bearer topsecret.bearer.value\npassword=hunter2\n' >&2
exit 1`
	newFixture(t, body, "")
	t.Setenv("MARVIN_SESSIONS", sesA)
	out, err := Run(context.Background(), "/message "+sesA+" hello")
	if err == nil {
		t.Fatalf("expected error, got %q", out)
	}
	msg := err.Error()
	for _, leaked := range []string{"topsecret.bearer.value", "hunter2", "\x1b"} {
		if strings.Contains(msg, leaked) {
			t.Errorf("error leaked %q: %q", leaked, msg)
		}
	}
	if !strings.Contains(msg, "upstream 503") {
		t.Errorf("error lost detail: %q", msg)
	}
	if strings.Contains(msg, "delivery uncertain") {
		t.Errorf("definite CLI failure should not be reported as uncertain: %q", msg)
	}
	if strings.Contains(msg, "\n") {
		t.Errorf("error is not single-line plain text: %q", msg)
	}
	assertPlainBoundedError(t, err)
}

func TestCLIErrorFromHugeStderrIsBounded(t *testing.T) {
	body := `i=0
while [ "$i" -lt 400 ]; do printf 'xxxxxxxxxxxxxxxxxxxx' >&2; i=$((i+1)); done
exit 1`
	newFixture(t, body, "")
	out, err := Run(context.Background(), "/sessions")
	if err == nil {
		t.Fatalf("expected error, got %q", out)
	}
	if len([]rune(err.Error())) > maxErrorRunes {
		t.Fatalf("error length %d exceeds %d: %q", len([]rune(err.Error())), maxErrorRunes, err)
	}
	assertPlainBoundedError(t, err)
}

func TestRexGroupsIdenticalPanesUnderTheirWorkspace(t *testing.T) {
	newFixture(t, "", defaultRexFixture)
	t.Setenv("REX_BLOCK", blkOwn)
	t.Setenv("FIXTURE_REX_SESSIONS", fmt.Sprintf(`{"sessions":[{"session_id":%q,"label":"silent-brook"}]}`, rexS1))
	t.Setenv("FIXTURE_REX_S1", rexS1)
	t.Setenv("FIXTURE_REX_BLOCKS_1", fmt.Sprintf(`{"blocks":[
		{"block_id":%q,"label":"shell"},
		{"block_id":%q,"label":"shell"},
		{"block_id":%q,"label":"shell"}
	]}`, blkA, blkOwn, blkB))
	out, err := Run(t.Context(), "/rex")
	if err != nil || !strings.Contains(out, "silent-brook") || !strings.Contains(out, "2 panes") ||
		!strings.Contains(out, "/rex ids") || strings.Contains(out, "block:") || strings.Contains(out, "session:") {
		t.Fatalf("unexpected summary: %s, %v", out, err)
	}
	details, evidence, err := Chat(t.Context(), "/rex ids", "en-US")
	if err != nil || !strings.Contains(details, blkA) || !strings.Contains(details, blkB) || strings.Contains(details, blkOwn) ||
		!strings.Contains(details, "silent-brook") || strings.Count(details, rexS1) != 1 || details != evidence {
		t.Fatalf("details: %s, %v", details, err)
	}
}

func TestRexRedactionKeepsIDsAndDetectsReplacedPanes(t *testing.T) {
	newFixture(t, "", defaultRexFixture)
	t.Setenv("FIXTURE_REX_SESSIONS", fmt.Sprintf(`{"sessions":[{"session_id":%q,"label":"Password:"}]}`, rexS1))
	t.Setenv("FIXTURE_REX_S1", rexS1)
	var previous string
	for _, block := range []string{blkA, blkB} {
		t.Setenv("FIXTURE_REX_BLOCKS_1", fmt.Sprintf(`{"blocks":[
			{"block_id":%q,"label":"build token=private token:"},
			{"block_id":"invalid token=bad","label":"Invalid row"}
		]}`, block))
		summary, evidence, err := Chat(t.Context(), "/rex", "en-US")
		if err != nil || previous == evidence || !strings.Contains(evidence, block) || !strings.Contains(evidence, rexS1) ||
			strings.Contains(summary+evidence, "private") || strings.Contains(summary+evidence, "Invalid row") {
			t.Fatalf("summary %q, evidence %q, err %v", summary, evidence, err)
		}
		previous = evidence
	}
}

func TestRexListsBlocksAndExcludesOwnBlock(t *testing.T) {
	fixture := newFixture(t, "", defaultRexFixture)
	t.Setenv("REX_BLOCK", blkOwn)
	t.Setenv("FIXTURE_REX_SESSIONS", fmt.Sprintf(`{"sessions":[{"session_id":%q,"label":"one"},{"session_id":%q,"label":"two"}]}`, rexS1, rexS2))
	t.Setenv("FIXTURE_REX_S1", rexS1)
	t.Setenv("FIXTURE_REX_BLOCKS_1", fmt.Sprintf(`{"blocks":[
		{"block_id":%q,"label":"build","window_id":"window:1","flavor":"com.superlogical.terminal.shell"},
		{"block_id":%q,"label":"own pane","window_id":"window:1"}
	]}`, blkA, blkOwn))
	t.Setenv("FIXTURE_REX_BLOCKS_2", fmt.Sprintf(`{"blocks":[{"block_id":%q,"label":"logs","window_id":"window:2"}]}`, blkB))

	out, err := Run(context.Background(), "/rex ids")
	if err != nil {
		t.Fatalf("Run(/rex) error: %v", err)
	}
	for _, want := range []string{blkA, "build", rexS1, blkB, "logs", rexS2} {
		if !strings.Contains(out, want) {
			t.Errorf("output missing %q:\n%s", want, out)
		}
	}
	for _, unwanted := range []string{blkOwn, "own pane"} {
		if strings.Contains(out, unwanted) {
			t.Errorf("output contains own block %q:\n%s", unwanted, out)
		}
	}
	calls := readCalls(t, fixture)
	if len(calls) != 3 {
		t.Fatalf("got %d calls, want 3: %#v", len(calls), calls)
	}
	assertCall(t, calls, 0, "ls", "--json", "--short=false")
	assertCall(t, calls, 1, "block", "ls", "-s", rexS1, "--json", "--short=false")
	assertCall(t, calls, 2, "block", "ls", "-s", rexS2, "--json", "--short=false")
}

func TestCaptureAllowedStripsANSIAndUsesExactArgs(t *testing.T) {
	fixture := newFixture(t, "", `if [ "$1" = capture ]; then
  printf '%s\n' "$FIXTURE_CAPTURE"
  exit 0
fi
exit 2`)
	t.Setenv("MARVIN_BLOCKS", blkA+" "+blkOwn)
	t.Setenv("REX_BLOCK", blkOwn)
	t.Setenv("FIXTURE_CAPTURE", "\x1b[31mhello capture\x1b[0m\nline two")
	out, err := Run(context.Background(), "/capture "+blkA)
	if err != nil {
		t.Fatalf("Run(/capture) error: %v", err)
	}
	if strings.Contains(out, "\x1b") {
		t.Errorf("output still contains ANSI: %q", out)
	}
	for _, want := range []string{"hello capture", "line two"} {
		if !strings.Contains(out, want) {
			t.Errorf("output missing %q: %q", want, out)
		}
	}
	assertCall(t, readCalls(t, fixture), 0, "capture", "-b", blkA, "--trim", "--unwrap")
}

func TestCaptureDeniedTargets(t *testing.T) {
	cases := []struct {
		name       string
		allow      string
		own        string
		command    string
		errContain string
	}{
		{"not allowlisted", blkA, "", "/capture " + blkB, "MARVIN_BLOCKS"},
		{"allowlist unset", "", "", "/capture " + blkA, "MARVIN_BLOCKS"},
		{"own block", blkOwn, blkOwn, "/capture " + blkOwn, "own Rex block"},
		{"label", blkA, "", "/capture logs", "invalid Rex block ID"},
		{"short id", blkA, "", "/capture block:01a2704a", "invalid Rex block ID"},
		{"flag injection", blkA, "", "/capture -b", "invalid Rex block ID"},
		{"path traversal", blkA, "", "/capture block:../../etc/passwd", "invalid Rex block ID"},
		{"extra argument", blkA, "", "/capture " + blkA + " extra", "usage: /capture"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fixture := newFixture(t, "", defaultRexFixture)
			if tc.allow != "" {
				t.Setenv("MARVIN_BLOCKS", tc.allow)
			}
			if tc.own != "" {
				t.Setenv("REX_BLOCK", tc.own)
			}
			out, err := Run(context.Background(), tc.command)
			if err == nil {
				t.Fatalf("expected error, got %q", out)
			}
			if !strings.Contains(err.Error(), tc.errContain) {
				t.Errorf("error %q missing %q", err, tc.errContain)
			}
			if calls := readCalls(t, fixture); len(calls) != 0 {
				t.Errorf("CLI invoked: %#v", calls)
			}
			assertPlainBoundedError(t, err)
		})
	}
}

func TestCaptureOutputIsBoundedToTail(t *testing.T) {
	newFixture(t, "", `if [ "$1" = capture ]; then
  printf '%s\n' "$FIXTURE_CAPTURE"
  exit 0
fi
exit 2`)
	t.Setenv("MARVIN_BLOCKS", blkA)
	t.Setenv("FIXTURE_CAPTURE", strings.Repeat("a", 6000)+"TAILMARK")
	out, err := Run(context.Background(), "/capture "+blkA)
	if err != nil {
		t.Fatalf("Run(/capture) error: %v", err)
	}
	if !strings.Contains(out, "TAILMARK") {
		t.Fatalf("tail marker missing:\n%s", out)
	}
	if !strings.Contains(out, "truncated") {
		t.Fatalf("truncation marker missing:\n%s", out)
	}
	if len([]rune(out)) > maxOutputRunes {
		t.Fatalf("output length %d exceeds %d", len([]rune(out)), maxOutputRunes)
	}
}

func TestCaptureCLIErrorRedacted(t *testing.T) {
	newFixture(t, "", `printf '\033[31mError: capture failed Authorization: Bearer abc.def.ghi token=zzz\n' >&2
exit 1`)
	t.Setenv("MARVIN_BLOCKS", blkA)
	out, err := Run(context.Background(), "/capture "+blkA)
	if err == nil {
		t.Fatalf("expected error, got %q", out)
	}
	for _, leaked := range []string{"abc.def.ghi", "zzz", "\x1b"} {
		if strings.Contains(err.Error(), leaked) {
			t.Errorf("error leaked %q: %q", leaked, err)
		}
	}
	if !strings.Contains(err.Error(), "capture failed") {
		t.Errorf("error lost detail: %q", err)
	}
	assertPlainBoundedError(t, err)
}

func TestSendSendsTextThenEnterWithoutShell(t *testing.T) {
	fixture := newFixture(t, "", `if [ "$1" = send ]; then exit 0; fi
if [ "$1" = send-key ]; then exit 0; fi
exit 2`)
	t.Setenv("MARVIN_BLOCKS", blkA)
	text := `-n hello $HOME; echo pwn`
	out, err := Run(context.Background(), "/send "+blkA+" "+text)
	if err != nil {
		t.Fatalf("Run(/send) error: %v", err)
	}
	if !strings.Contains(out, "Sent") || !strings.Contains(out, blkA) {
		t.Fatalf("unexpected output: %q", out)
	}
	calls := readCalls(t, fixture)
	if len(calls) != 2 {
		t.Fatalf("got %d calls, want 2: %#v", len(calls), calls)
	}
	assertCall(t, calls, 0, "send", "-b", blkA, "--", text)
	assertCall(t, calls, 1, "send-key", "-b", blkA, "enter")
}

func TestSendFailureDoesNotPressEnter(t *testing.T) {
	fixture := newFixture(t, "", `if [ "$1" = send ]; then
  printf 'send rejected\n' >&2
  exit 1
fi
exit 2`)
	t.Setenv("MARVIN_BLOCKS", blkA)
	out, err := Run(context.Background(), "/send "+blkA+" hello")
	if err == nil {
		t.Fatalf("expected error, got %q", out)
	}
	if !strings.Contains(err.Error(), "send rejected") {
		t.Errorf("error missing detail: %q", err)
	}
	calls := readCalls(t, fixture)
	if len(calls) != 1 {
		t.Fatalf("send-key ran after failed send: %#v", calls)
	}
	assertCall(t, calls, 0, "send", "-b", blkA, "--", "hello")
	assertPlainBoundedError(t, err)
}

func TestSendEnterFailureReported(t *testing.T) {
	fixture := newFixture(t, "", `if [ "$1" = send ]; then exit 0; fi
if [ "$1" = send-key ]; then
  printf 'enter rejected\n' >&2
  exit 1
fi
exit 2`)
	t.Setenv("MARVIN_BLOCKS", blkA)
	out, err := Run(context.Background(), "/send "+blkA+" hello")
	if err == nil {
		t.Fatalf("expected error, got %q", out)
	}
	for _, want := range []string{"enter", "enter rejected"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q missing %q", err, want)
		}
	}
	if len(readCalls(t, fixture)) != 2 {
		t.Fatalf("unexpected calls: %#v", readCalls(t, fixture))
	}
	assertPlainBoundedError(t, err)
}

func TestSendIncompletePipeDrainIsUncertainAndSkipsEnter(t *testing.T) {
	fixture := newFixture(t, "", `if [ "$1" = send ]; then
  ( sleep 5 ) &
  exit 0
fi
exit 2`)
	t.Setenv("MARVIN_BLOCKS", blkA)
	out, err := Run(context.Background(), "/send "+blkA+" hello")
	if err == nil {
		t.Fatalf("expected uncertain send error, got %q", out)
	}
	for _, want := range []string{"delivery uncertain", "Enter was not pressed", "WaitDelay"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q missing %q", err, want)
		}
	}
	if strings.Contains(err.Error(), "rex failed") {
		t.Errorf("incomplete drain reported as definite failure: %q", err)
	}
	calls := readCalls(t, fixture)
	if len(calls) != 1 {
		t.Fatalf("send-key ran after incomplete send drain: %#v", calls)
	}
	assertCall(t, calls, 0, "send", "-b", blkA, "--", "hello")
	assertPlainBoundedError(t, err)
}

func TestSendTimeoutReportsUncertainOutcomeAndSkipsEnter(t *testing.T) {
	fixture := newFixture(t, "", `: > "$FIXTURE_MARKER"
sleep 30`)
	marker := filepath.Join(fixture, "active.marker")
	t.Setenv("FIXTURE_MARKER", marker)
	t.Setenv("MARVIN_BLOCKS", blkA)
	out, err := runUntilActiveThenStop(t, marker, context.DeadlineExceeded, "/send "+blkA+" hello")
	if err == nil {
		t.Fatalf("expected timeout error, got %q", out)
	}
	for _, want := range []string{"delivery uncertain", "Enter was not pressed", "timed out"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q missing %q", err, want)
		}
	}
	calls := readCalls(t, fixture)
	if len(calls) != 1 {
		t.Fatalf("send-key ran after timed out send: %#v", calls)
	}
	assertCall(t, calls, 0, "send", "-b", blkA, "--", "hello")
	assertPlainBoundedError(t, err)
}

func TestSendEnterTimeoutReportsUncertainOutcome(t *testing.T) {
	fixture := newFixture(t, "", `if [ "$1" = send ]; then exit 0; fi
: > "$FIXTURE_MARKER"
sleep 30`)
	marker := filepath.Join(fixture, "active.marker")
	t.Setenv("FIXTURE_MARKER", marker)
	t.Setenv("MARVIN_BLOCKS", blkA)
	out, err := runUntilActiveThenStop(t, marker, context.DeadlineExceeded, "/send "+blkA+" hello")
	if err == nil {
		t.Fatalf("expected timeout error, got %q", out)
	}
	for _, want := range []string{"delivery uncertain", "pressing Enter", "timed out", "outcome is uncertain"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q missing %q", err, want)
		}
	}
	calls := readCalls(t, fixture)
	if len(calls) != 2 {
		t.Fatalf("got %d calls, want 2: %#v", len(calls), calls)
	}
	assertCall(t, calls, 0, "send", "-b", blkA, "--", "hello")
	assertCall(t, calls, 1, "send-key", "-b", blkA, "enter")
	assertPlainBoundedError(t, err)
}

func TestSendDeniedTargets(t *testing.T) {
	cases := []struct {
		name       string
		allow      string
		own        string
		command    string
		errContain string
	}{
		{"not allowlisted", blkA, "", "/send " + blkB + " hi", "MARVIN_BLOCKS"},
		{"allowlist unset", "", "", "/send " + blkA + " hi", "MARVIN_BLOCKS"},
		{"own block", blkOwn, blkOwn, "/send " + blkOwn + " hi", "own Rex block"},
		{"malformed id", blkA, "", "/send logs hi", "invalid Rex block ID"},
		{"missing text", blkA, "", "/send " + blkA, "usage: /send"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fixture := newFixture(t, "", defaultRexFixture)
			if tc.allow != "" {
				t.Setenv("MARVIN_BLOCKS", tc.allow)
			}
			if tc.own != "" {
				t.Setenv("REX_BLOCK", tc.own)
			}
			out, err := Run(context.Background(), tc.command)
			if err == nil {
				t.Fatalf("expected error, got %q", out)
			}
			if !strings.Contains(err.Error(), tc.errContain) {
				t.Errorf("error %q missing %q", err, tc.errContain)
			}
			if calls := readCalls(t, fixture); len(calls) != 0 {
				t.Errorf("CLI invoked: %#v", calls)
			}
			assertPlainBoundedError(t, err)
		})
	}
}

func TestParseErrorsAndUsage(t *testing.T) {
	newFixture(t, defaultOpencodeFixture, defaultRexFixture)
	cases := []struct {
		command string
		want    string
	}{
		{"", "empty command"},
		{"   ", "empty command"},
		{"/unknown", "unknown command"},
		{"/sessions extra", "usage: /sessions"},
		{"/rex extra", "usage: /rex"},
		{"/session", "usage: /session"},
		{"/session " + sesA + " extra", "usage: /session"},
		{"/message", "usage: /message"},
		{"/capture", "usage: /capture"},
		{"/send", "usage: /send"},
		{"/" + strings.Repeat("x", maxCommandRunes+1), "too long"},
	}
	for _, tc := range cases {
		out, err := Run(context.Background(), tc.command)
		if err == nil {
			t.Fatalf("Run(%q) expected error, got %q", tc.command, out)
		}
		if !strings.Contains(err.Error(), tc.want) {
			t.Errorf("Run(%q) error %q missing %q", tc.command, err, tc.want)
		}
		if out != "" {
			t.Errorf("Run(%q) returned output on error: %q", tc.command, out)
		}
		assertPlainBoundedError(t, err)
	}
}

func TestContextTimeoutIsBoundedAndPrompt(t *testing.T) {
	fixture := newFixture(t, `: > "$FIXTURE_MARKER"
sleep 30`, "")
	marker := filepath.Join(fixture, "active.marker")
	t.Setenv("FIXTURE_MARKER", marker)
	out, err := runUntilActiveThenStop(t, marker, context.DeadlineExceeded, "/sessions")
	if err == nil {
		t.Fatalf("expected timeout error, got %q", out)
	}
	if !strings.Contains(err.Error(), "timed out") {
		t.Errorf("error %q missing 'timed out'", err)
	}
	if calls := readCalls(t, fixture); len(calls) != 1 {
		t.Errorf("unexpected calls: %#v", calls)
	}
	assertPlainBoundedError(t, err)
}

func TestMissingBinaryIsActionable(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	out, err := Run(context.Background(), "/sessions")
	if err == nil {
		t.Fatalf("expected error, got %q", out)
	}
	if !strings.Contains(err.Error(), "opencode") || !strings.Contains(err.Error(), "not found") {
		t.Errorf("error %q should name missing CLI", err)
	}
	assertPlainBoundedError(t, err)
}

func TestRedactSecrets(t *testing.T) {
	cases := map[string]string{
		"Authorization: Bearer topsecret.token.value": "topsecret.token.value",
		"token=supersecret123":                        "supersecret123",
		"api_key: sk-abcdefghijk12345":                "sk-abcdefghijk12345",
		"password=hunter2":                            "hunter2",
		"https://user:pass@example.com/repo":          "user:pass",
		"ghp_abcdefghijklmnop":                        "ghp_abcdefghijklmnop",
		"jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop": "eyJhbGciOiJIUzI1NiJ9",
	}
	for input, secret := range cases {
		got := redactSecrets(input)
		if strings.Contains(got, secret) {
			t.Errorf("redactSecrets(%q) = %q still contains %q", input, got, secret)
		}
	}
	if got := redactSecrets("Session not found: ses_abc123"); got != "Session not found: ses_abc123" {
		t.Errorf("benign message altered: %q", got)
	}
}

func assertPlainBoundedError(t *testing.T, err error) {
	t.Helper()
	msg := err.Error()
	if msg == "" {
		t.Error("empty error message")
	}
	if len([]rune(msg)) > maxErrorRunes {
		t.Errorf("error has %d runes, max %d: %q", len([]rune(msg)), maxErrorRunes, msg)
	}
	for _, r := range msg {
		if r < 0x20 && r != ' ' {
			t.Errorf("error contains control rune %U: %q", r, msg)
			break
		}
	}
	if strings.Contains(msg, "\x1b") {
		t.Errorf("error contains ESC: %q", msg)
	}
}

package host

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

const (
	wsBlkA = "block:aaaaaaaa-1111-4111-8111-111111111111"
	wsBlkB = "block:bbbbbbbb-2222-4222-8222-222222222222"
	wsBlkC = "block:cccccccc-3333-4333-8333-333333333333"
	wsBlkD = "block:dddddddd-4444-4444-8444-444444444444"
	wsBlkE = "block:ffffffff-6666-4666-8666-666666666666"
)

const workspaceRexFixture = `if [ "$1" = run ]; then
  if [ -n "$FIXTURE_REX_RUN_STDERR" ]; then printf '%s\n' "$FIXTURE_REX_RUN_STDERR" >&2; fi
  if [ -n "$FIXTURE_REX_RUN_OUTPUT" ]; then printf '%s\n' "$FIXTURE_REX_RUN_OUTPUT"; fi
  exit "${FIXTURE_REX_RUN_EXIT:-0}"
fi
if [ "$1" = block ] && [ "$2" = close ]; then
  if [ -n "$FIXTURE_REX_CLOSE_MARKER" ]; then : > "$FIXTURE_REX_CLOSE_MARKER"; fi
  if [ -n "$FIXTURE_REX_CLOSE_SLEEP" ]; then sleep "$FIXTURE_REX_CLOSE_SLEEP"; fi
  if [ -n "$FIXTURE_REX_CLOSE_STDERR" ]; then printf '%s\n' "$FIXTURE_REX_CLOSE_STDERR" >&2; fi
  if [ -n "$FIXTURE_REX_CLOSE_OUTPUT" ]; then printf '%s\n' "$FIXTURE_REX_CLOSE_OUTPUT"; fi
  exit "${FIXTURE_REX_CLOSE_EXIT:-0}"
fi
printf 'unexpected args: %s\n' "$*" >&2
exit 2`

const workspaceConcurrentRexFixture = `if [ "$1" = run ]; then
  i=1
  while ! mkdir "$FIXTURE_COUNTER_DIR/$i" 2>/dev/null; do i=$((i+1)); done
  printf '{"block_ids":["block:eeeeeeee-5555-4555-8555-55555555555%s"]}\n' "$i"
  exit 0
fi
if [ "$1" = block ] && [ "$2" = close ]; then
  sleep 0.05
  exit 0
fi
printf 'unexpected args: %s\n' "$*" >&2
exit 2`

func newWorkspaceFixture(t *testing.T) string {
	t.Helper()
	for _, key := range []string{
		"FIXTURE_REX_CLOSE_MARKER",
		"FIXTURE_REX_RUN_OUTPUT", "FIXTURE_REX_RUN_STDERR", "FIXTURE_REX_CLOSE_OUTPUT",
		"FIXTURE_REX_CLOSE_STDERR", "FIXTURE_REX_CLOSE_SLEEP",
	} {
		t.Setenv(key, "")
	}
	t.Setenv("FIXTURE_REX_RUN_EXIT", "0")
	t.Setenv("FIXTURE_REX_CLOSE_EXIT", "0")
	t.Setenv("MARVIN_REX_SESSION", rexS1)
	return newFixture(t, "", workspaceRexFixture)
}

func hasExecutableZsh() bool {
	info, err := os.Stat("/bin/zsh")
	return err == nil && info.Mode().IsRegular() && info.Mode()&0o111 != 0
}

func expectedWorkspaceRunCall(session, cwd, label string) []string {
	args := []string{"run", "-s", session, "-c", cwd, "--focus=false", "--label", label, "--json", "--"}
	if hasExecutableZsh() {
		return append(args, "/bin/zsh", "-f")
	}
	return append(args, "/bin/sh")
}

func TestWorkspaceDisabledByDefault(t *testing.T) {
	for _, tc := range []struct {
		name string
		env  string
	}{
		{"empty", ""},
		{"short", "session:1"},
		{"not-uuid", "session:not-a-uuid"},
		{"bad-uuid", "session:aaaaaaaa-1111-4111-8111-11111111111g"},
		{"missing-prefix", "aaaaaaaa-1111-4111-8111-111111111111"},
		{"flag", "--session"},
		{"extra-field", rexS1 + " extra"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fixture := newWorkspaceFixture(t)
			t.Setenv("MARVIN_REX_SESSION", tc.env)
			if _, err := Workspace(context.Background(), "/terminal build"); err == nil || !strings.Contains(err.Error(), "MARVIN_REX_SESSION") {
				t.Fatalf("Workspace(/terminal) error = %v, want MARVIN_REX_SESSION denial", err)
			}
			if _, err := Workspace(context.Background(), "/close "+wsBlkA); err == nil || !strings.Contains(err.Error(), "MARVIN_REX_SESSION") {
				t.Fatalf("Workspace(/close) error = %v, want MARVIN_REX_SESSION denial", err)
			}
			if OwnsBlock(wsBlkA) {
				t.Fatal("OwnsBlock true while workspace disabled")
			}
			if calls := readCalls(t, fixture); len(calls) != 0 {
				t.Fatalf("disabled workspace ran rex: %#v", calls)
			}
		})
	}
	t.Run("unset", func(t *testing.T) {
		fixture := newWorkspaceFixture(t)
		if err := os.Unsetenv("MARVIN_REX_SESSION"); err != nil {
			t.Fatal(err)
		}
		if _, err := Workspace(context.Background(), "/terminal build"); err == nil || !strings.Contains(err.Error(), "MARVIN_REX_SESSION") {
			t.Fatalf("Workspace(/terminal) error = %v, want disabled denial", err)
		}
		if calls := readCalls(t, fixture); len(calls) != 0 {
			t.Fatalf("unset workspace ran rex: %#v", calls)
		}
	})
}

func TestWorkspaceTerminalCreatesRegisteredBlock(t *testing.T) {
	fixture := newWorkspaceFixture(t)
	t.Setenv("FIXTURE_REX_RUN_OUTPUT", fmt.Sprintf(`{"data":{"block_ids":[%q],"window_id":"window:11111111-1111-4111-8111-111111111111"}}`, wsBlkA))
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	out, err := Workspace(context.Background(), "/terminal build logs")
	if err != nil {
		t.Fatalf("Workspace(/terminal) error: %v", err)
	}
	if out != wsBlkA {
		t.Fatalf("output = %q, want %q", out, wsBlkA)
	}
	if !OwnsBlock(wsBlkA) {
		t.Fatal("OwnsBlock false for created block")
	}
	for _, bad := range []string{wsBlkB, "", "block:aaaaaaaa", wsBlkA + " ", "block:aaaaaaaa-1111-4111-8111-111111111111 "} {
		if OwnsBlock(bad) {
			t.Errorf("OwnsBlock(%q) = true, want false", bad)
		}
	}
	calls := readCalls(t, fixture)
	if len(calls) != 1 {
		t.Fatalf("got %d calls, want 1: %#v", len(calls), calls)
	}
	assertCall(t, calls, 0, expectedWorkspaceRunCall(rexS1, cwd, "build logs")...)
	call := calls[0]
	if len(call) < 10 || call[9] != "--" {
		t.Fatalf("missing -- separator: %#v", call)
	}
	tail := call[10:]
	zsh := len(tail) == 2 && tail[0] == "/bin/zsh" && tail[1] == "-f"
	sh := len(tail) == 1 && tail[0] == "/bin/sh"
	if !zsh && !sh {
		t.Fatalf("unexpected shell argv after --: %#v", tail)
	}
	if _, err := Workspace(context.Background(), "/close "+wsBlkA); err != nil {
		t.Fatalf("cleanup close error: %v", err)
	}
	if OwnsBlock(wsBlkA) {
		t.Fatal("OwnsBlock true after cleanup close")
	}
}

func TestWorkspaceTerminalRejectsUnsafeLabels(t *testing.T) {
	for _, label := range []string{
		"", "-flag", "a;b", "a\nb", "a\tb", "a$(id)", "a`id`", "a|b", "a>b", "a&b",
		"a/b", "a'b", `a"b`, "a: b", "café", strings.Repeat("a", 61),
	} {
		t.Run(fmt.Sprintf("label_%q", label), func(t *testing.T) {
			fixture := newWorkspaceFixture(t)
			t.Setenv("FIXTURE_REX_RUN_OUTPUT", fmt.Sprintf(`{"block_ids":[%q]}`, wsBlkE))
			command := "/terminal"
			if label != "" {
				command += " " + label
			}
			if _, err := Workspace(context.Background(), command); err == nil {
				t.Fatalf("Workspace(%q) succeeded, want label denial", command)
			}
			if calls := readCalls(t, fixture); len(calls) != 0 {
				t.Fatalf("unsafe label ran rex: %#v", calls)
			}
			if OwnsBlock(wsBlkE) {
				t.Fatal("unsafe label registered a block")
			}
		})
	}
}

func TestWorkspaceTerminalRejectsBadResponses(t *testing.T) {
	for _, tc := range []struct {
		name   string
		output string
		exit   string
		stderr string
		want   string
	}{
		{"empty", "", "0", "", "invalid Rex run response"},
		{"not-json", "not json", "0", "", "invalid Rex run response"},
		{"missing-block-ids", `{"data":{}}`, "0", "", "invalid Rex run response"},
		{"empty-block-ids", `{"block_ids":[]}`, "0", "", "expected one full"},
		{"two-blocks", fmt.Sprintf(`{"block_ids":[%q,%q]}`, wsBlkA, wsBlkB), "0", "", "expected one full"},
		{"short-id", `{"block_ids":["block:aaaaaaaa"]}`, "0", "", "expected one full"},
		{"bad-prefix", `{"block_ids":["session:aaaaaaaa-1111-4111-8111-111111111111"]}`, "0", "", "expected one full"},
		{"cli-failure", "", "1", "rex exploded", "rex failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fixture := newWorkspaceFixture(t)
			t.Setenv("FIXTURE_REX_RUN_OUTPUT", tc.output)
			t.Setenv("FIXTURE_REX_RUN_EXIT", tc.exit)
			t.Setenv("FIXTURE_REX_RUN_STDERR", tc.stderr)
			if _, err := Workspace(context.Background(), "/terminal build"); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error = %v, want containing %q", err, tc.want)
			}
			if OwnsBlock(wsBlkA) || OwnsBlock(wsBlkB) {
				t.Fatal("bad response registered a block")
			}
			if calls := readCalls(t, fixture); len(calls) != 1 {
				t.Fatalf("got %d calls, want 1: %#v", len(calls), calls)
			}
		})
	}
}

func TestWorkspaceCloseOwnedLifecycle(t *testing.T) {
	fixture := newWorkspaceFixture(t)
	t.Setenv("FIXTURE_REX_RUN_OUTPUT", fmt.Sprintf(`{"block_ids":[%q]}`, wsBlkA))
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	out, err := Workspace(context.Background(), "/terminal work")
	if err != nil || out != wsBlkA {
		t.Fatalf("create = %q, %v", out, err)
	}
	out, err = Workspace(context.Background(), "/close "+wsBlkA)
	if err != nil || !strings.Contains(out, wsBlkA) {
		t.Fatalf("close = %q, %v", out, err)
	}
	if OwnsBlock(wsBlkA) {
		t.Fatal("OwnsBlock true after successful close")
	}
	calls := readCalls(t, fixture)
	if len(calls) != 2 {
		t.Fatalf("got %d calls, want 2: %#v", len(calls), calls)
	}
	assertCall(t, calls, 0, expectedWorkspaceRunCall(rexS1, cwd, "work")...)
	assertCall(t, calls, 1, "block", "close", "-s", rexS1, wsBlkA)
	if _, err := Workspace(context.Background(), "/close "+wsBlkA); err == nil {
		t.Fatal("second close succeeded, want not-owned denial")
	}
	if calls := readCalls(t, fixture); len(calls) != 2 {
		t.Fatalf("second close called rex: %#v", calls)
	}
}

func TestOwnedBlockAccessEndsWhenClosed(t *testing.T) {
	t.Setenv("MARVIN_REX_SESSION", rexS1)
	t.Setenv("MARVIN_BLOCKS", "")
	t.Setenv("FIXTURE_REX_RUN_OUTPUT", fmt.Sprintf(`{"block_ids":[%q]}`, wsBlkA))
	newFixture(t, "", `if [ "$1" = capture ]; then echo "build succeeded"; exit 0; fi
if [ "$1" = send ] || [ "$1" = send-key ]; then exit 0; fi
`+workspaceRexFixture)
	id, err := Run(t.Context(), "/terminal build")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Run(t.Context(), "/send "+id+" make"); err != nil {
		t.Fatal(err)
	}
	if got, err := Run(t.Context(), "/capture "+id); err != nil || !strings.Contains(got, "build succeeded") {
		t.Fatal(got, err)
	}
	if _, err := Run(t.Context(), "/close "+id); err != nil {
		t.Fatal(err)
	}
	if _, err := Run(t.Context(), "/send "+id+" make"); err == nil {
		t.Fatal("closed block still authorized")
	}
}

func TestRexDoesNotInheritMarvinCredentials(t *testing.T) {
	t.Setenv("MARVIN_TOKEN", "fixture-private-token")
	t.Setenv("MARVIN_BLOCKS", wsBlkA)
	newFixture(t, "", `if [ -n "$MARVIN_TOKEN" ]; then echo leaked; else echo private; fi`)
	got, err := Run(t.Context(), "/capture "+wsBlkA)
	if err != nil || strings.TrimSpace(got) != "private" {
		t.Fatal(got, err)
	}
}

func TestWorkspaceCloseDeniesUnmanagedAndMalformedIDs(t *testing.T) {
	fixture := newWorkspaceFixture(t)
	t.Setenv("FIXTURE_REX_RUN_OUTPUT", fmt.Sprintf(`{"block_ids":[%q]}`, wsBlkB))
	if out, err := Workspace(context.Background(), "/terminal owned"); err != nil || out != wsBlkB {
		t.Fatalf("create = %q, %v", out, err)
	}
	if !OwnsBlock(wsBlkB) {
		t.Fatal("OwnsBlock false after create")
	}
	for _, command := range []string{
		"/close " + wsBlkC,
		"/close block:bbbbbbbb-2222-4222-8222-22222222222",
		"/close block:bbbbbbbb-2222-4222-8222-22222222222z",
		"/close bbbbbbbb-2222-4222-8222-222222222222",
		"/close " + wsBlkB + "/extra",
		"/close " + wsBlkB + " extra",
		"/close",
		"/terminal",
		"/unknown " + wsBlkB,
		"block close " + wsBlkB,
	} {
		if _, err := Workspace(context.Background(), command); err == nil {
			t.Errorf("Workspace(%q) succeeded, want denial", command)
		}
	}
	if calls := readCalls(t, fixture); len(calls) != 1 {
		t.Fatalf("denied commands called rex: %#v", calls)
	}
	t.Setenv("MARVIN_REX_SESSION", "")
	if _, err := Workspace(context.Background(), "/close "+wsBlkB); err == nil || !strings.Contains(err.Error(), "MARVIN_REX_SESSION") {
		t.Fatalf("disabled close error = %v", err)
	}
	if !OwnsBlock(wsBlkB) {
		t.Fatal("disabled close lost ownership")
	}
	if calls := readCalls(t, fixture); len(calls) != 1 {
		t.Fatalf("disabled close called rex: %#v", calls)
	}
	t.Setenv("MARVIN_REX_SESSION", rexS1)
	if _, err := Workspace(context.Background(), "/close "+wsBlkB); err != nil {
		t.Fatalf("close after re-enable error: %v", err)
	}
	if OwnsBlock(wsBlkB) {
		t.Fatal("OwnsBlock true after close")
	}
	calls := readCalls(t, fixture)
	if len(calls) != 2 {
		t.Fatalf("got %d calls, want 2: %#v", len(calls), calls)
	}
	assertCall(t, calls, 1, "block", "close", "-s", rexS1, wsBlkB)
}

func TestWorkspaceCloseFailureKeepsOwnershipForRetry(t *testing.T) {
	fixture := newWorkspaceFixture(t)
	t.Setenv("FIXTURE_REX_RUN_OUTPUT", fmt.Sprintf(`{"block_ids":[%q]}`, wsBlkD))
	if _, err := Workspace(context.Background(), "/terminal retry"); err != nil {
		t.Fatalf("create error: %v", err)
	}
	t.Setenv("FIXTURE_REX_CLOSE_EXIT", "1")
	t.Setenv("FIXTURE_REX_CLOSE_STDERR", "close rejected")
	if _, err := Workspace(context.Background(), "/close "+wsBlkD); err == nil || !strings.Contains(err.Error(), "could not close") {
		t.Fatalf("failed close error = %v", err)
	}
	if !OwnsBlock(wsBlkD) {
		t.Fatal("failed close lost ownership")
	}
	if calls := readCalls(t, fixture); len(calls) != 2 {
		t.Fatalf("got %d calls, want 2: %#v", len(calls), calls)
	}
	t.Setenv("FIXTURE_REX_CLOSE_EXIT", "0")
	t.Setenv("FIXTURE_REX_CLOSE_STDERR", "")
	if _, err := Workspace(context.Background(), "/close "+wsBlkD); err != nil {
		t.Fatalf("retry close error: %v", err)
	}
	if OwnsBlock(wsBlkD) {
		t.Fatal("OwnsBlock true after retry success")
	}
	calls := readCalls(t, fixture)
	if len(calls) != 3 {
		t.Fatalf("got %d calls, want 3: %#v", len(calls), calls)
	}
	assertCall(t, calls, 2, "block", "close", "-s", rexS1, wsBlkD)
	if _, err := Workspace(context.Background(), "/close "+wsBlkD); err == nil {
		t.Fatal("close after success succeeded again")
	}
	if calls := readCalls(t, fixture); len(calls) != 3 {
		t.Fatalf("close after success called rex: %#v", calls)
	}
}

func TestWorkspaceOverlappingCloseRejectsSecondAndAllowsRetry(t *testing.T) {
	fixture := newWorkspaceFixture(t)
	t.Setenv("FIXTURE_REX_RUN_OUTPUT", fmt.Sprintf(`{"block_ids":[%q]}`, wsBlkA))
	if _, err := Workspace(context.Background(), "/terminal overlap"); err != nil {
		t.Fatalf("create error: %v", err)
	}
	marker := filepath.Join(t.TempDir(), "close.marker")
	t.Setenv("FIXTURE_REX_CLOSE_MARKER", marker)
	t.Setenv("FIXTURE_REX_CLOSE_SLEEP", "0.3")
	t.Setenv("FIXTURE_REX_CLOSE_EXIT", "1")
	t.Setenv("FIXTURE_REX_CLOSE_STDERR", "close rejected")

	firstDone := make(chan runOutcome, 1)
	go func() {
		out, err := Workspace(context.Background(), "/close "+wsBlkA)
		firstDone <- runOutcome{out: out, err: err}
	}()
	waitForMarker(t, marker)
	secondDone := make(chan runOutcome, 1)
	go func() {
		out, err := Workspace(context.Background(), "/close "+wsBlkA)
		secondDone <- runOutcome{out: out, err: err}
	}()
	first := awaitOutcome(t, firstDone, "first close")
	second := awaitOutcome(t, secondDone, "overlapping close")
	if first.err == nil || !strings.Contains(first.err.Error(), "could not close") {
		t.Fatalf("first close = %q, %v, want failed close", first.out, first.err)
	}
	if second.err == nil || !strings.Contains(second.err.Error(), "already being closed") {
		t.Fatalf("overlapping close = %q, %v, want already being closed", second.out, second.err)
	}
	if !OwnsBlock(wsBlkA) {
		t.Fatal("failed close lost ownership")
	}
	if calls := readCalls(t, fixture); len(calls) != 2 {
		t.Fatalf("overlapping close dispatched rex: %#v", calls)
	}

	t.Setenv("FIXTURE_REX_CLOSE_MARKER", "")
	t.Setenv("FIXTURE_REX_CLOSE_SLEEP", "")
	t.Setenv("FIXTURE_REX_CLOSE_EXIT", "0")
	t.Setenv("FIXTURE_REX_CLOSE_STDERR", "")
	if _, err := Workspace(context.Background(), "/close "+wsBlkA); err != nil {
		t.Fatalf("retry close error: %v", err)
	}
	if OwnsBlock(wsBlkA) {
		t.Fatal("OwnsBlock true after retry success")
	}
	calls := readCalls(t, fixture)
	if len(calls) != 3 {
		t.Fatalf("got %d calls, want 3: %#v", len(calls), calls)
	}
	assertCall(t, calls, 2, "block", "close", "-s", rexS1, wsBlkA)
}

func TestWorkspaceConcurrentCreateAndClose(t *testing.T) {
	t.Setenv("MARVIN_REX_SESSION", rexS1)
	t.Setenv("FIXTURE_COUNTER_DIR", filepath.Join(t.TempDir(), "counters"))
	if err := os.Mkdir(os.Getenv("FIXTURE_COUNTER_DIR"), 0o755); err != nil {
		t.Fatal(err)
	}
	newFixture(t, "", workspaceConcurrentRexFixture)

	const n = 4
	ids := make([]string, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			ids[i], errs[i] = Workspace(context.Background(), fmt.Sprintf("/terminal worker %d", i+1))
		}(i)
	}
	wg.Wait()
	seen := map[string]bool{}
	for i := 0; i < n; i++ {
		if errs[i] != nil {
			t.Fatalf("concurrent create %d error: %v", i, errs[i])
		}
		if !rexBlockIDRe.MatchString(ids[i]) || seen[ids[i]] {
			t.Fatalf("concurrent create %d returned invalid or duplicate ID %q", i, ids[i])
		}
		seen[ids[i]] = true
		if !OwnsBlock(ids[i]) {
			t.Fatalf("OwnsBlock(%q) false after concurrent create", ids[i])
		}
	}

	watcherDone := make(chan struct{})
	var watcher sync.WaitGroup
	watcher.Add(1)
	go func() {
		defer watcher.Done()
		for {
			select {
			case <-watcherDone:
				return
			default:
				OwnsBlock(ids[0])
			}
		}
	}()
	closeErrs := make([]error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, closeErrs[i] = Workspace(context.Background(), "/close "+ids[0])
		}(i)
	}
	wg.Wait()
	close(watcherDone)
	watcher.Wait()
	successes := 0
	for _, err := range closeErrs {
		if err == nil {
			successes++
		}
	}
	if successes != 1 {
		t.Fatalf("concurrent double close had %d successes, want 1 (errors: %v)", successes, closeErrs)
	}
	if OwnsBlock(ids[0]) {
		t.Fatal("OwnsBlock true after concurrent close")
	}

	for i := 1; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if _, err := Workspace(context.Background(), "/close "+ids[i]); err != nil {
				errs[i] = err
			}
		}(i)
	}
	wg.Wait()
	for i := 1; i < n; i++ {
		if errs[i] != nil {
			t.Fatalf("concurrent close %d error: %v", i, errs[i])
		}
		if OwnsBlock(ids[i]) {
			t.Fatalf("OwnsBlock(%q) true after concurrent close", ids[i])
		}
	}
}

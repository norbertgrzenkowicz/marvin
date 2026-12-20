package host

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	coordBlkA = "block:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	coordBlkB = "block:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
)

const coordLogEventFunc = `log_event() {
  i=1
  while ! mkdir "$EVENT_DIR/$i" 2>/dev/null; do i=$((i+1)); done
  {
    for arg in "$@"; do printf '%s\n' "$arg"; done
  } > "$EVENT_DIR/$i/args"
}`

func newCoordFixture(t *testing.T, rexBody string) string {
	t.Helper()
	dir := t.TempDir()
	events := filepath.Join(dir, "events")
	if err := os.Mkdir(events, 0o755); err != nil {
		t.Fatal(err)
	}
	script := "#!/bin/sh\n" + coordLogEventFunc + "\nlog_event \"$@\"\n" + rexBody + "\n"
	if err := os.WriteFile(filepath.Join(dir, "rex"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("EVENT_DIR", events)
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return dir
}

func clearCoordEvents(t *testing.T, fixture string) {
	t.Helper()
	events := filepath.Join(fixture, "events")
	if err := os.RemoveAll(events); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(events, 0o755); err != nil {
		t.Fatal(err)
	}
}

func readCoordEvents(t *testing.T, fixture string) [][]string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(fixture, "events"))
	if err != nil {
		t.Fatal(err)
	}
	type numbered struct {
		n    int
		name string
	}
	var ordered []numbered
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		n, err := strconv.Atoi(entry.Name())
		if err != nil {
			t.Fatalf("unexpected event entry %q: %v", entry.Name(), err)
		}
		ordered = append(ordered, numbered{n: n, name: entry.Name()})
	}
	sort.Slice(ordered, func(i, j int) bool { return ordered[i].n < ordered[j].n })
	var events [][]string
	for _, item := range ordered {
		data, err := os.ReadFile(filepath.Join(fixture, "events", item.name, "args"))
		if err != nil {
			t.Fatal(err)
		}
		text := strings.TrimSuffix(string(data), "\n")
		if text == "" {
			events = append(events, nil)
			continue
		}
		events = append(events, strings.Split(text, "\n"))
	}
	return events
}

func awaitOutcome(t *testing.T, done <-chan runOutcome, what string) runOutcome {
	t.Helper()
	select {
	case res := <-done:
		return res
	case <-time.After(5 * time.Second):
		t.Fatalf("%s did not finish", what)
		return runOutcome{}
	}
}

func assertNoBlockLocks(t *testing.T) {
	t.Helper()
	blockLocksMu.Lock()
	defer blockLocksMu.Unlock()
	if len(blockLocks) != 0 {
		t.Fatalf("block lock table leaked %d entries: %#v", len(blockLocks), blockLocks)
	}
}

func assertCoordEvents(t *testing.T, fixture string, want ...[]string) {
	t.Helper()
	events := readCoordEvents(t, fixture)
	if len(events) != len(want) {
		t.Fatalf("got %d events, want %d: %#v", len(events), len(want), events)
	}
	for i := range want {
		assertCall(t, events, i, want[i]...)
	}
}

func TestSendSerializesTextAndEnterPerBlock(t *testing.T) {
	fixture := newCoordFixture(t, `if [ "$1" = send ] && [ "$5" = first ]; then
  : > "$FIXTURE_MARKER"
  sleep 0.25
fi
exit 0`)
	marker := filepath.Join(fixture, "first.active")
	t.Setenv("FIXTURE_MARKER", marker)
	t.Setenv("MARVIN_BLOCKS", blkA)

	firstDone := make(chan runOutcome, 1)
	go func() {
		out, err := Run(context.Background(), "/send "+blkA+" first")
		firstDone <- runOutcome{out: out, err: err}
	}()
	waitForMarker(t, marker)
	secondDone := make(chan runOutcome, 1)
	go func() {
		out, err := Run(context.Background(), "/send "+blkA+" second")
		secondDone <- runOutcome{out: out, err: err}
	}()
	first := awaitOutcome(t, firstDone, "first send")
	second := awaitOutcome(t, secondDone, "second send")
	if first.err != nil || first.out == "" {
		t.Fatalf("first send = %q, %v", first.out, first.err)
	}
	if second.err != nil || second.out == "" {
		t.Fatalf("second send = %q, %v", second.out, second.err)
	}
	assertCoordEvents(t, fixture,
		[]string{"send", "-b", blkA, "--", "first"},
		[]string{"send-key", "-b", blkA, "enter"},
		[]string{"send", "-b", blkA, "--", "second"},
		[]string{"send-key", "-b", blkA, "enter"},
	)
	assertNoBlockLocks(t)
}

func TestSendManyConcurrentSameBlockStayPaired(t *testing.T) {
	fixture := newCoordFixture(t, `if [ "$1" = send ]; then
  sleep 0.02
fi
exit 0`)
	t.Setenv("MARVIN_BLOCKS", blkA)
	const n = 6
	results := make([]runOutcome, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			out, err := Run(context.Background(), fmt.Sprintf("/send %s text-%d", blkA, i))
			results[i] = runOutcome{out: out, err: err}
		}(i)
	}
	wg.Wait()
	for i, res := range results {
		if res.err != nil {
			t.Fatalf("concurrent send %d error: %v", i, res.err)
		}
	}
	events := readCoordEvents(t, fixture)
	if len(events) != 2*n {
		t.Fatalf("got %d events, want %d: %#v", len(events), 2*n, events)
	}
	seen := map[string]bool{}
	for i := 0; i < n; i++ {
		sendArgs := events[2*i]
		if len(sendArgs) != 5 || sendArgs[0] != "send" || sendArgs[1] != "-b" || sendArgs[2] != blkA || sendArgs[3] != "--" {
			t.Fatalf("event %d is not a send to %s: %#v", 2*i, blkA, sendArgs)
		}
		text := sendArgs[4]
		if seen[text] || !strings.HasPrefix(text, "text-") {
			t.Fatalf("event %d has unexpected or duplicate text %q", 2*i, text)
		}
		seen[text] = true
		assertCall(t, events, 2*i+1, "send-key", "-b", blkA, "enter")
	}
	if len(seen) != n {
		t.Fatalf("got %d distinct sends, want %d", len(seen), n)
	}
	assertNoBlockLocks(t)
}

func TestSendDifferentBlocksConcurrently(t *testing.T) {
	fixture := newCoordFixture(t, `if [ "$1" = send ]; then
  : > "$FIXTURE_MARKERS/$5"
  tries=0
  while [ ! -f "$FIXTURE_MARKERS/alpha" ] || [ ! -f "$FIXTURE_MARKERS/beta" ]; do
    tries=$((tries+1))
    if [ "$tries" -gt 200 ]; then
      printf 'blocks serialized\n' >&2
      exit 9
    fi
    sleep 0.01
  done
fi
exit 0`)
	markers := filepath.Join(fixture, "markers")
	if err := os.Mkdir(markers, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FIXTURE_MARKERS", markers)
	t.Setenv("MARVIN_BLOCKS", blkA+","+blkB)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	doneA := make(chan runOutcome, 1)
	doneB := make(chan runOutcome, 1)
	go func() {
		out, err := Run(ctx, "/send "+blkA+" alpha")
		doneA <- runOutcome{out: out, err: err}
	}()
	go func() {
		out, err := Run(ctx, "/send "+blkB+" beta")
		doneB <- runOutcome{out: out, err: err}
	}()
	resA := awaitOutcome(t, doneA, "send to first block")
	resB := awaitOutcome(t, doneB, "send to second block")
	if resA.err != nil {
		t.Fatalf("send to first block error: %v", resA.err)
	}
	if resB.err != nil {
		t.Fatalf("send to second block error: %v", resB.err)
	}
	assertNoBlockLocks(t)
}

func TestCloseWaitsForInFlightSendEnter(t *testing.T) {
	fixture := newCoordFixture(t, `if [ "$1" = run ]; then
  printf '{"block_ids":["%s"]}\n' "$FIXTURE_BLOCK"
  exit 0
fi
if [ "$1" = send ] && [ "$5" = slow ]; then
  : > "$FIXTURE_MARKER"
  sleep 0.25
fi
exit 0`)
	id := coordBlkA
	t.Setenv("MARVIN_REX_SESSION", rexS1)
	t.Setenv("MARVIN_BLOCKS", "")
	t.Setenv("FIXTURE_BLOCK", id)
	marker := filepath.Join(fixture, "send.active")
	t.Setenv("FIXTURE_MARKER", marker)

	out, err := Workspace(context.Background(), "/terminal work")
	if err != nil || out != id {
		t.Fatalf("create terminal = %q, %v", out, err)
	}
	clearCoordEvents(t, fixture)

	sendDone := make(chan runOutcome, 1)
	go func() {
		out, err := Run(context.Background(), "/send "+id+" slow")
		sendDone <- runOutcome{out: out, err: err}
	}()
	waitForMarker(t, marker)
	closeDone := make(chan runOutcome, 1)
	go func() {
		out, err := Workspace(context.Background(), "/close "+id)
		closeDone <- runOutcome{out: out, err: err}
	}()
	sendRes := awaitOutcome(t, sendDone, "in-flight send")
	closeRes := awaitOutcome(t, closeDone, "close")
	if sendRes.err != nil {
		t.Fatalf("send error: %v", sendRes.err)
	}
	if closeRes.err != nil {
		t.Fatalf("close error: %v", closeRes.err)
	}
	if OwnsBlock(id) {
		t.Fatal("block still owned after close")
	}
	assertCoordEvents(t, fixture,
		[]string{"send", "-b", id, "--", "slow"},
		[]string{"send-key", "-b", id, "enter"},
		[]string{"block", "close", "-s", rexS1, id},
	)
	assertNoBlockLocks(t)
}

func TestCloseBlocksSendUntilClosed(t *testing.T) {
	fixture := newCoordFixture(t, `if [ "$1" = run ]; then
  printf '{"block_ids":["%s"]}\n' "$FIXTURE_BLOCK"
  exit 0
fi
if [ "$1" = block ] && [ "$2" = close ]; then
  : > "$FIXTURE_CLOSE_MARKER"
  sleep 0.25
  exit 0
fi
exit 0`)
	id := coordBlkB
	t.Setenv("MARVIN_REX_SESSION", rexS1)
	t.Setenv("MARVIN_BLOCKS", "")
	t.Setenv("FIXTURE_BLOCK", id)
	closeMarker := filepath.Join(fixture, "close.active")
	t.Setenv("FIXTURE_CLOSE_MARKER", closeMarker)

	out, err := Workspace(context.Background(), "/terminal work")
	if err != nil || out != id {
		t.Fatalf("create terminal = %q, %v", out, err)
	}
	clearCoordEvents(t, fixture)

	closeDone := make(chan runOutcome, 1)
	go func() {
		out, err := Workspace(context.Background(), "/close "+id)
		closeDone <- runOutcome{out: out, err: err}
	}()
	waitForMarker(t, closeMarker)
	sendDone := make(chan runOutcome, 1)
	go func() {
		out, err := Run(context.Background(), "/send "+id+" blocked")
		sendDone <- runOutcome{out: out, err: err}
	}()
	closeRes := awaitOutcome(t, closeDone, "close")
	sendRes := awaitOutcome(t, sendDone, "send racing close")
	if closeRes.err != nil {
		t.Fatalf("close error: %v", closeRes.err)
	}
	if sendRes.err == nil {
		t.Fatalf("send succeeded after close: %q", sendRes.out)
	}
	if !strings.Contains(sendRes.err.Error(), "not permitted") {
		t.Fatalf("send error = %q, want not permitted", sendRes.err)
	}
	if OwnsBlock(id) {
		t.Fatal("block still owned after close")
	}
	assertCoordEvents(t, fixture,
		[]string{"block", "close", "-s", rexS1, id},
	)
	assertNoBlockLocks(t)
}

func TestSendWaiterCancellationReturnsWithoutSending(t *testing.T) {
	fixture := newCoordFixture(t, `if [ "$1" = send ] && [ "$5" = hold ]; then
  : > "$FIXTURE_MARKER"
  sleep 0.3
fi
exit 0`)
	marker := filepath.Join(fixture, "hold.active")
	t.Setenv("FIXTURE_MARKER", marker)
	t.Setenv("MARVIN_BLOCKS", blkA)

	holdDone := make(chan runOutcome, 1)
	go func() {
		out, err := Run(context.Background(), "/send "+blkA+" hold")
		holdDone <- runOutcome{out: out, err: err}
	}()
	waitForMarker(t, marker)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	waiterDone := make(chan runOutcome, 1)
	go func() {
		out, err := Run(ctx, "/send "+blkA+" blocked")
		waiterDone <- runOutcome{out: out, err: err}
	}()
	select {
	case res := <-waiterDone:
		t.Fatalf("canceled send waiter finished before cancellation: %q, %v", res.out, res.err)
	case <-time.After(40 * time.Millisecond):
	}
	cancel()
	waiter := awaitOutcome(t, waiterDone, "canceled send waiter")
	if waiter.err == nil {
		t.Fatalf("canceled send waiter succeeded: %q", waiter.out)
	}
	if waiter.out != "" {
		t.Fatalf("canceled send waiter returned output %q", waiter.out)
	}
	for _, want := range []string{"not started", "canceled"} {
		if !strings.Contains(waiter.err.Error(), want) {
			t.Errorf("canceled send waiter error %q missing %q", waiter.err, want)
		}
	}
	hold := awaitOutcome(t, holdDone, "holding send")
	if hold.err != nil {
		t.Fatalf("holding send error: %v", hold.err)
	}
	assertCoordEvents(t, fixture,
		[]string{"send", "-b", blkA, "--", "hold"},
		[]string{"send-key", "-b", blkA, "enter"},
	)
	assertNoBlockLocks(t)
}

func TestCloseWaiterCancellationLeavesOwnership(t *testing.T) {
	fixture := newCoordFixture(t, `if [ "$1" = run ]; then
  printf '{"block_ids":["%s"]}\n' "$FIXTURE_BLOCK"
  exit 0
fi
if [ "$1" = send ] && [ "$5" = hold ]; then
  : > "$FIXTURE_MARKER"
  sleep 0.3
fi
exit 0`)
	id := coordBlkA
	t.Setenv("MARVIN_REX_SESSION", rexS1)
	t.Setenv("MARVIN_BLOCKS", "")
	t.Setenv("FIXTURE_BLOCK", id)
	marker := filepath.Join(fixture, "hold.active")
	t.Setenv("FIXTURE_MARKER", marker)

	out, err := Workspace(context.Background(), "/terminal work")
	if err != nil || out != id {
		t.Fatalf("create terminal = %q, %v", out, err)
	}
	clearCoordEvents(t, fixture)

	holdDone := make(chan runOutcome, 1)
	go func() {
		out, err := Run(context.Background(), "/send "+id+" hold")
		holdDone <- runOutcome{out: out, err: err}
	}()
	waitForMarker(t, marker)

	ctx, cancel := context.WithCancel(context.Background())
	closeDone := make(chan runOutcome, 1)
	go func() {
		out, err := Workspace(ctx, "/close "+id)
		closeDone <- runOutcome{out: out, err: err}
	}()
	select {
	case res := <-closeDone:
		cancel()
		t.Fatalf("canceled close waiter finished before cancellation: %q, %v", res.out, res.err)
	case <-time.After(40 * time.Millisecond):
	}
	cancel()
	closeRes := awaitOutcome(t, closeDone, "canceled close waiter")
	if closeRes.err == nil {
		t.Fatalf("canceled close waiter succeeded: %q", closeRes.out)
	}
	for _, want := range []string{"not started", "canceled"} {
		if !strings.Contains(closeRes.err.Error(), want) {
			t.Errorf("canceled close error %q missing %q", closeRes.err, want)
		}
	}
	if !OwnsBlock(id) {
		t.Fatal("canceled close waiter lost ownership")
	}
	hold := awaitOutcome(t, holdDone, "holding send")
	if hold.err != nil {
		t.Fatalf("holding send error: %v", hold.err)
	}
	retryDone := make(chan runOutcome, 1)
	go func() {
		out, err := Workspace(context.Background(), "/close "+id)
		retryDone <- runOutcome{out: out, err: err}
	}()
	retry := awaitOutcome(t, retryDone, "retry close")
	if retry.err != nil {
		t.Fatalf("retry close error: %v", retry.err)
	}
	if OwnsBlock(id) {
		t.Fatal("block still owned after retry close")
	}
	assertCoordEvents(t, fixture,
		[]string{"send", "-b", id, "--", "hold"},
		[]string{"send-key", "-b", id, "enter"},
		[]string{"block", "close", "-s", rexS1, id},
	)
	assertNoBlockLocks(t)
}

func TestSendUncertainDeliveryReleasesBlockGate(t *testing.T) {
	fixture := newCoordFixture(t, `if [ "$1" = send ] && [ "$5" = hang ]; then
  : > "$FIXTURE_MARKER"
  sleep 30
fi
exit 0`)
	marker := filepath.Join(fixture, "hang.active")
	t.Setenv("FIXTURE_MARKER", marker)
	t.Setenv("MARVIN_BLOCKS", blkA)

	ctx := newManualContext()
	done := make(chan runOutcome, 1)
	go func() {
		out, err := Run(ctx, "/send "+blkA+" hang")
		done <- runOutcome{out: out, err: err}
	}()
	waitForMarker(t, marker)
	ctx.stop(context.Canceled)
	uncertain := awaitOutcome(t, done, "uncertain send")
	if uncertain.err == nil {
		t.Fatalf("uncertain send succeeded: %q", uncertain.out)
	}
	for _, want := range []string{"delivery uncertain", "canceled"} {
		if !strings.Contains(uncertain.err.Error(), want) {
			t.Errorf("uncertain send error %q missing %q", uncertain.err, want)
		}
	}
	afterDone := make(chan runOutcome, 1)
	go func() {
		out, err := Run(context.Background(), "/send "+blkA+" after")
		afterDone <- runOutcome{out: out, err: err}
	}()
	after := awaitOutcome(t, afterDone, "send after uncertain delivery")
	if after.err != nil {
		t.Fatalf("send after uncertain delivery error: %v", after.err)
	}
	assertCoordEvents(t, fixture,
		[]string{"send", "-b", blkA, "--", "hang"},
		[]string{"send", "-b", blkA, "--", "after"},
		[]string{"send-key", "-b", blkA, "enter"},
	)
	assertNoBlockLocks(t)
}

//go:build unix

package cli_test

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"marvin/internal/cli"
)

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// drainingScript makes the leader print and exit 0 while a same-group
// descendant keeps stdout open past the leader's exit.
func drainingScript(ready, late, writeDelay string) string {
	return "printf 'dummy'\n" +
		"( : > " + shellQuote(ready) + "; /bin/sleep " + writeDelay + "; : > " + shellQuote(late) + "; /bin/sleep 5 ) &\n" +
		"exit 0\n"
}

func newTestCmd(ctx context.Context, script string, waitDelay time.Duration, stdout, stderr *bytes.Buffer) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", script)
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	cmd.WaitDelay = waitDelay
	return cmd
}

func waitForFile(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		if _, err := os.Stat(path); err == nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("fixture never created %s", path)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func assertAbsent(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("marker %s exists (err=%v); descendant survived", path, err)
	}
}

func TestRunExitErrorKillsDrainingDescendant(t *testing.T) {
	markers := t.TempDir()
	ready := filepath.Join(markers, "ready")
	late := filepath.Join(markers, "late")
	script := "printf 'dummy'\n" +
		"( : > " + shellQuote(ready) + "; /bin/sleep 0.5; : > " + shellQuote(late) + "; /bin/sleep 5 ) &\n" +
		"exit 7\n"
	ctx := context.Background()
	var stdout, stderr bytes.Buffer
	cmd := newTestCmd(ctx, script, 100*time.Millisecond, &stdout, &stderr)

	start := time.Now()
	err := cli.Run(ctx, cmd)
	elapsed := time.Since(start)
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) || exitErr.ExitCode() != 7 {
		t.Fatalf("Run = %v, want ExitError status 7", err)
	}
	if !errors.Is(err, exec.ErrWaitDelay) {
		t.Fatalf("Run = %v, want ErrWaitDelay signal for incomplete drain", err)
	}
	if elapsed > time.Second {
		t.Fatalf("Run took %s; WaitDelay was not honored", elapsed)
	}
	time.Sleep(550 * time.Millisecond)
	assertAbsent(t, late)
}

func TestRunSuccessDoesNotKillHelper(t *testing.T) {
	late := filepath.Join(t.TempDir(), "late")
	script := "( /bin/sleep 0.2; : > " + shellQuote(late) + " ) >/dev/null 2>&1 &\n" +
		"printf 'ok'\n" +
		"exit 0\n"
	ctx := context.Background()
	var stdout, stderr bytes.Buffer
	cmd := newTestCmd(ctx, script, time.Second, &stdout, &stderr)
	if err := cli.Run(ctx, cmd); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if stdout.String() != "ok" {
		t.Fatalf("stdout = %q, want ok", stdout.String())
	}
	time.Sleep(350 * time.Millisecond)
	if _, err := os.Stat(late); err != nil {
		t.Fatalf("helper did not survive uneventful success: %v", err)
	}
}

func TestRunCancelRejectsLateSuccessAndKillsDrainingDescendant(t *testing.T) {
	markers := t.TempDir()
	ready := filepath.Join(markers, "ready")
	late := filepath.Join(markers, "late")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var stdout, stderr bytes.Buffer
	cmd := newTestCmd(ctx, drainingScript(ready, late, "0.5"), 5*time.Second, &stdout, &stderr)

	done := make(chan error, 1)
	go func() {
		done <- cli.Run(ctx, cmd)
	}()
	waitForFile(t, ready)
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Run = %v, want context.Canceled (late leader success must not win)", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not stop after cancellation")
	}
	time.Sleep(600 * time.Millisecond)
	assertAbsent(t, late)
}

func TestRunDeadlineKillsDrainingDescendant(t *testing.T) {
	markers := t.TempDir()
	ready := filepath.Join(markers, "ready")
	late := filepath.Join(markers, "late")
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	var stdout, stderr bytes.Buffer
	cmd := newTestCmd(ctx, drainingScript(ready, late, "0.5"), 5*time.Second, &stdout, &stderr)

	start := time.Now()
	err := cli.Run(ctx, cmd)
	elapsed := time.Since(start)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Run = %v, want context.DeadlineExceeded", err)
	}
	if elapsed > time.Second {
		t.Fatalf("Run took %s; deadline did not cover draining pipe", elapsed)
	}
	time.Sleep(600 * time.Millisecond)
	assertAbsent(t, late)
}

func TestRunWaitDelayKillsDescendant(t *testing.T) {
	markers := t.TempDir()
	ready := filepath.Join(markers, "ready")
	late := filepath.Join(markers, "late")
	ctx := context.Background()
	var stdout, stderr bytes.Buffer
	cmd := newTestCmd(ctx, drainingScript(ready, late, "0.5"), 150*time.Millisecond, &stdout, &stderr)

	start := time.Now()
	err := cli.Run(ctx, cmd)
	elapsed := time.Since(start)
	if !errors.Is(err, exec.ErrWaitDelay) {
		t.Fatalf("Run = %v, want exec.ErrWaitDelay", err)
	}
	if elapsed > time.Second {
		t.Fatalf("Run took %s; WaitDelay was not honored", elapsed)
	}
	time.Sleep(600 * time.Millisecond)
	assertAbsent(t, late)
}

func TestRunCancelKillsDescendantsWithoutPipes(t *testing.T) {
	markers := t.TempDir()
	ready := filepath.Join(markers, "ready")
	late := filepath.Join(markers, "late")
	script := "( /bin/sleep 0.5; : > " + shellQuote(late) + " ) >/dev/null 2>&1 &\n" +
		": > " + shellQuote(ready) + "\n" +
		"/bin/sleep 5\n"
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var stdout, stderr bytes.Buffer
	cmd := newTestCmd(ctx, script, 5*time.Second, &stdout, &stderr)

	done := make(chan error, 1)
	go func() {
		done <- cli.Run(ctx, cmd)
	}()
	waitForFile(t, ready)
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Run = %v, want context.Canceled", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not stop after cancellation")
	}
	time.Sleep(650 * time.Millisecond)
	assertAbsent(t, late)
}

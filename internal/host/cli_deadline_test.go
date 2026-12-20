//go:build unix

package host

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestExecCLIDeadlineKillsPipeHoldersBeforeLateWrite(t *testing.T) {
	cases := []struct {
		name   string
		script string
	}{
		{
			name: "leader holds pipe",
			script: `printf 'leader-ready\n'
while :; do :; done`,
		},
		{
			name: "descendant holds pipe",
			script: `printf 'leader-ready\n'
(
  : > "$LATE_FILE.ready"
  trap '' PIPE
  sleep 1.1
  printf 'late-write\n' || true
  : > "$LATE_FILE"
) &
while [ ! -f "$LATE_FILE.ready" ]; do sleep 0.01; done
while :; do sleep 0.05; done`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fixture := newFixture(t, "", tc.script)
			lateFile := filepath.Join(fixture, "late-write")
			t.Setenv("LATE_FILE", lateFile)

			ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
			defer cancel()
			stdout := &headBuffer{max: maxOutputRunes}
			stderr := &headBuffer{max: maxStderrBytes}
			start := time.Now()
			err := execCLI(ctx, "rex", []string{"send", "-b", blkA, "--", "hi"}, stdout, stderr)
			elapsed := time.Since(start)

			var failure *cliFailure
			if !errors.As(err, &failure) || failure.kind != failureTimeout {
				t.Fatalf("execCLI error = %#v, want timeout cliFailure", err)
			}
			if elapsed >= 500*time.Millisecond {
				t.Fatalf("execCLI returned after %s; 200ms deadline waited for a pipe holder", elapsed)
			}
			if strings.Contains(stdout.buf.String(), "late-write") {
				t.Fatalf("late descendant output reached buffer: %q", stdout.buf.String())
			}

			if remaining := time.Until(start.Add(1300 * time.Millisecond)); remaining > 0 {
				time.Sleep(remaining)
			}
			if _, err := os.Stat(lateFile); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("late descendant write at 1.1s occurred (stat err=%v)", err)
			}
			if strings.Contains(stdout.buf.String(), "late-write") {
				t.Fatalf("late descendant output reached buffer after return: %q", stdout.buf.String())
			}
		})
	}
}

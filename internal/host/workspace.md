# Rex workspace terminal control

Optional, disabled by default. `workspace.go` adds a separate command entry point for Marvin-managed Rex terminals; existing `/capture` and `/send` routing stays in `host.go`.

```go
func Workspace(ctx context.Context, command string) (string, error)
func OwnsBlock(id string) bool
```

## Configuration

Set `MARVIN_REX_SESSION` to one full Rex session ID, `session:<uuid>`. Missing, empty, short, or malformed values deny `/terminal` and `/close` before any CLI call. The variable is read per call. The process never calls `os.Setenv` or shares a mutated environment.

## Commands

- `/terminal <label>` creates a background terminal in `MARVIN_REX_SESSION` at the current working directory with `rex run -s <session> -c <cwd> --focus=false --label <label> --json -- /bin/zsh -f` (or `-- /bin/sh` when `/bin/zsh` is not executable). Labels are 1-60 plain characters: letters, digits, spaces, `.`, `_`, `-`, starting with a letter or digit. No user-supplied command reaches the shell. The returned block ID must be exactly one full `block:<uuid>`; only then is it registered. Success returns the `block:<uuid>` handle.
- `/close <blockID>` accepts only one full `block:<uuid>` ID registered by this Marvin process. It runs `rex block close -s <session> <blockID>`. A successful close removes the registration. A failed close keeps ownership so the caller can retry. Unmanaged, partial, or malformed IDs are rejected without a CLI call.

## Registry and wiring

`OwnsBlock(id)` reports whether `id` is a valid full block ID created by this process and not yet closed. The registry is guarded by a mutex. Concurrent closes of one block allow exactly one in-flight close; other callers get an error. Failed closes release the in-flight flag; successful closes delete the entry.

`Run` routes `/terminal` and `/close` to `Workspace`. `/capture` and `/send` also accept process-owned block IDs. After a restart, blocks require explicit `MARVIN_BLOCKS` access. Close an older block from Rex itself.

## Errors and limits

- Errors are single-line, plain text, redacted and bounded by the existing `boundError` rules (300 characters).
- Ambiguous CLI timeouts or cancellations report `terminal creation uncertain` or `close uncertain`; definite failures report `rex failed: ...`.
- Creation is never retried automatically. A timed-out `rex run` may have created a block outside the registry.
- Commands use `exec.CommandContext` arguments directly, never a shell string. No live Rex session is touched by tests.

## Verification

```sh
go test -race ./internal/host
```

`workspace_test.go` uses executable fixture `rex` scripts on `PATH`. It covers default denial, malformed session and label rejection, exact `rex run` arguments, response validation, unmanaged and partial ID denial, create/close lifecycle, failed close retry, disabled close, and concurrent create/close registry behavior.

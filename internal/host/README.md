# internal/host

Scoped local host control for Marvin. Entry points:

```go
func Commands() []string
func Run(ctx context.Context, command string) (string, error)
func Chat(ctx context.Context, command, language string) (text, evidence string, err error)
```

`Commands` returns the direct user commands and their usage. `Run` executes one command and returns plain text. Errors return an empty string. On error, `Run` returns a single-line plain text error of at most 300 characters. ANSI escapes, control characters and credential-looking values are removed. Standard output is limited to 4,000 characters; captures keep the tail. Explicit ID listings allow 24,000 characters to fit a full page of 50 sessions or 100 panes.

## Commands

| Command | Target | Transport |
|---|---|---|
| `/sessions [ids]` | OpenCode sessions in the current project | `opencode api get /api/session?location[directory]=<cwd>&directory=<cwd>...` plus `/api/session/active` |
| `/session <sessionID>` | Allowlisted OpenCode session | session info, active status, latest messages |
| `/message <sessionID> <text>` | Allowlisted OpenCode session | `POST /api/session/<id>/prompt` with JSON body; response must confirm `data: Session.Inbox.User` |
| `/rex [ids]` | All Rex sessions visible to the user | `rex ls --json`, then `rex block ls -s <session> --json` |
| `/capture <blockID>` | Owned or allowlisted Rex block | `rex capture -b <id> --trim --unwrap` |
| `/send <blockID> <text>` | Owned or allowlisted Rex block | `rex send -b <id> -- <text>`, then `rex send-key -b <id> enter` |
| `/terminal <label>` | Configured `MARVIN_REX_SESSION` | `rex run` in the project directory |
| `/close <blockID>` | Terminal created by this process | `rex block close` |

See [Rex workspaces](workspace.md) for setup and ownership rules. The Go API accepts a leading `/` or a bare command. Chat requires `/`.

`/sessions` puts running work first, shows up to six titles and counts completed background tasks. `/rex` groups panes by workspace. Add `ids` to either command for the detailed listing. `Chat` gives watches and subsequent workflow steps the underlying, redacted listing, including rows omitted from the summary. Listing a target grants no access to it.

## Target rules

- `/session` and `/message` require the full OpenCode session ID (`ses_...`) in `MARVIN_SESSIONS`.
- `/capture` and `/send` require a full Rex block ID (`block:<uuid>`) created by this process or listed in `MARVIN_BLOCKS`.
- Both allowlists are comma or whitespace separated exact ID lists. An empty list grants no access to existing targets. There are no wildcards.
- The current OpenCode session (`OPENCODE_SESSION_ID`, or `OPENCODE_SESSION`) is excluded from `/sessions` and refused by `/session` and `/message`.
- The current Rex block (`REX_BLOCK`) is excluded from `/rex` and refused by `/capture` and `/send`.
- IDs are validated before any CLI call. Short labels, short Rex IDs and flag-like IDs are rejected. Arguments go directly to `exec.CommandContext`. CLI processes do not inherit `MARVIN_*` variables. Sending to a shell can execute a command.

## Acknowledgment and delivery outcomes

- OpenCode defaults `opencode api` to the home location. `/sessions` puts the current directory in the request path as `location[directory]` and `directory`, then filters returned sessions by `location.directory`.
- `/message` parses the V2 prompt response. A confirmed acknowledgment has `data.id` starting `msg_`, `data.sessionID` equal to the target, `data.type` equal to `user`, and `data.delivery` equal to `steer` or `queue`. It reports the returned message ID.
- A structured response such as `_tag` or `error` is reported as `opencode rejected message: ...`.
- A timeout, cancellation, abrupt process exit, empty/malformed response or mismatched acknowledgment reports `delivery uncertain` and says the message may have been queued. A definite non-zero CLI failure is reported as a failure, not as uncertain.
- `/send` keeps text and Enter together. Other sends and `/close` wait for that block. Different blocks can run concurrently.
- `/send` reports `delivery uncertain` if `rex send` times out or its output is incomplete (Enter was not pressed), or if `rex send-key enter` fails (text was sent, command outcome is uncertain). Check `/capture` before retrying. A successful send confirms key delivery; the command may still be running.

## Limits and failures

- Each CLI call has a 15 second timeout, bounded by the caller's context.
- Command input is limited to 65536 characters; outgoing text is limited to 16384 characters.
- CLI stdout for JSON calls is limited to 4 MiB; errors keep at most the first 16 KiB of stderr. Captures keep the last 64 KiB before trimming to the display limit.
- Errors redact bearer tokens, JWTs, common API key prefixes and `key=value` credential assignments, including `Authorization`, `token`, `api_key`, `password` and `secret`.
- Missing CLIs report `<name> CLI not found in PATH`.

## Verification

```sh
go test ./internal/host
```

Tests use fixture `opencode` and `rex` executables placed first on `PATH`. They record each argument, return controlled JSON and errors, and verify allowlists, exclusions, ID validation, output bounds, redaction and timeouts. They also cover project-location query parameters, prompt acknowledgments, structured failures and uncertain delivery outcomes without touching real sessions.

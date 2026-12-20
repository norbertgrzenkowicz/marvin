# internal/provider

One-shot text generation through existing signed-in CLIs. No API keys are copied.

```go
ok := provider.Available("opencode") // empty id means opencode; PATH check only
text, err := provider.Generate(ctx, "claude", prompt)
```

## Providers

| ID | Invocation | Constraint |
|---|---|---|
| `opencode` (default) | `opencode api post /api/experimental/generate/text --data <json>` | Stateless v2 generate endpoint, no tools. Body: `{"prompt":"...","model":{"providerID":"...","id":"..."}}`. |
| `claude` | `claude -p --output-format text --tools "" --strict-mcp-config --safe-mode --no-session-persistence --disable-slash-commands` | All built-in tools disabled; prompt on stdin. |
| `codex` | `codex exec --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules --sandbox read-only --disable shell_tool --disable unified_exec --disable view_image -c web_search="disabled" --color never -C <dir> -o <dir>/last-message.txt -` | Read-only sandbox, shell/unified exec/web search/image view disabled, prompt on stdin, text from `-o`. |
| `agy` | `agy --sandbox --mode plan --no-server --disable-slash-commands --output-format text -p` | Opt-in only: `MARVIN_ENABLE_AGY=1`. Sandboxed print mode; tools cannot be fully disabled via CLI flags. |

`opencode` model comes from `MARVIN_MODEL` as `providerID/modelID` (split on the first `/`). Default: `opencode-go/deepseek-v4.1-flash`. Invalid values fail before launch.

`opencode` retries once only when complete stdout parses as JSON with `"_tag":"ModelNotFoundError"`, reusing the same model, temp dir and original deadline. Incomplete or oversized output never triggers a retry. A persistent model lookup failure returns an error pointing to `MARVIN_MODEL` and `opencode models`.

### Codex limitations

`--ignore-user-config` skips user config/MCP servers. Read-only sandbox and empty temp dir block writes. The code-mode `exec` tool still exists and exposes `apply_patch`, clock and MCP-resource helpers; collaboration/subagent and sleep tools may remain. No shell or web search runs.

## Bounds and isolation

- Fresh empty `marvin-provider-*` temp dir per call, removed on return; `PWD` set to it.
- Child env is an allowlist: `HOME`, `PATH`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `TMP`, `TEMP`, `LANG`, `LANGUAGE`, `LC_*`, `TZ`, `TERM`, `COLORTERM`, `NO_COLOR`, `XDG_*`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`. All `MARVIN_*`, secrets, agent markers and proxies are dropped.
- Arguments go directly to `exec.CommandContext`, never through a shell.
- Context deadline capped at 120 s; timeout/cancel kill the process group.
- Stdout and `-o` files capped at 1 MiB; stderr capped, redacted, then trimmed to 400 bytes.
- Errors redact private keys, URL credentials, Bearer/Basic tokens before generic `key=value` or JSON assignments, common key formats and sensitive env values.
- No permission-bypass flags.

## Tests

```sh
go test ./internal/provider
```

Executable fake CLIs on `PATH`; no real provider calls. Covers request/model shape, opt-in gating, fixture args, env allowlist, isolation, bounds, redaction, timeout and cancellation.

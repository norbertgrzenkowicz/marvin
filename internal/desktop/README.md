# internal/desktop

Minimal stdio MCP client for local desktop automation servers, built on the Go standard library. It owns one configured desktop command (for example `cuse mcp` on macOS and Linux, or `computer-use-linux mcp` on Linux) and exposes only the tool names mapped in its config.

## API

- `Load(path string) (*Client, error)`: reads and validates the JSON config. An empty path returns a valid disabled client (`Tools()` is empty, `Call` fails with "not configured"). Load starts no process.
- `(*Client).Tools() []Tool`: mapped tools in config order. `Tool` fields: `Name`, `Description` string; `Computer`, `ReadOnly` bool. JSON keys are `name`, `description`, `computer`, `readOnly`. `Computer` is always `true`.
- `(*Client).InputSchema(name string) json.RawMessage`: configured expected-arguments schema for a planner, or nil. A copy; mutating it is safe.
- `(*Client).Call(ctx, name string, args json.RawMessage) (string, error)`: maps `name` to its upstream tool and calls it over stdio. Starts and initializes the child lazily on first call, then reuses it. `nil`, empty, or `null` args become `{}`.
- `(*Client).Close() error`: stops the child. Later calls fail. Calls are serialized; queued calls honor their context cancellation.

## Config

Unknown fields, including any `shell` field, are rejected. The executable and argv are fixed by config; arguments are passed to `exec.Command` directly, never through a shell.

- `command`: executable path or name (absolute path recommended). No leading/trailing whitespace, no NUL/CR/LF.
- `args`: optional fixed argv, up to 64 entries, no NUL.
- `tools[]` (non-empty):
  - `name`: exposed name (`[A-Za-z0-9_.-]{1,128}`, unique).
  - `upstream`: upstream MCP tool name on the configured server.
  - `description`: planner-facing description (required).
  - `readOnly`: bool shown to the planner; `computer` is always reported true.
  - `inputSchema`: optional JSON Schema object describing expected args. The client validates the model's args against it before starting or calling upstream: `type`, `required`, `properties`, `additionalProperties`, `items`, `enum`, `minimum`/`maximum`, `minLength`/`maxLength`, `minItems`/`maxItems`. Unsupported keywords are ignored. With `additionalProperties: false`, unknown args are rejected.

The model supplies only a mapped exposed name and a JSON object of args. It cannot select the executable, argv, shell, environment, or an unmapped upstream tool. `readOnly` is metadata for the planner and UI; it is not an upstream sandbox. Map only tools the owner wants reachable.

## Protocol behavior

- Transport: newline-delimited JSON-RPC 2.0 over the child's stdin/stdout. Child stderr is discarded and never exposed to callers.
- Handshake: `initialize` (requesting protocol `2025-06-18`), then `notifications/initialized`, before any `tools/call`. The initialize result must be a JSON object with a supported `protocolVersion` (`2024-11-05`, `2025-03-26`, `2025-06-18`, `2025-11-25`) and a `capabilities` object containing a `tools` object; otherwise the child is stopped and the call fails.
- Request IDs increase per session. Server notifications are ignored. Server-initiated requests get JSON-RPC error `-32601` and do not disturb the pending call.
- Results: the `tools/call` result must be a JSON object with a `content` array and valid blocks (`text` needs a string `text`; `image`/`audio` need string `data` and `mimeType`; `resource_link` needs a string `uri`; `isError` must be a JSON boolean, so `null` is rejected; content entries must be objects, so `null` entries are rejected; `structuredContent` if non-null must be an object). Null or malformed results and results with no meaningful text and no structured content (including empty, whitespace-only, or image-only output without structured content) are rejected. Text blocks are joined with newlines. Image and audio blocks are replaced by `[image omitted]` / `[audio omitted]`; pixel/base64 payloads are never returned. When content has no meaningful text, compact `structuredContent` is preserved after any non-text placeholders (for example `[image omitted]\n{"count":12}`). With no content blocks, compact `structuredContent` is returned. `isError: true` and JSON-RPC errors become Go errors but keep the session; transport, protocol, malformed-result, and bound failures stop the child, and the next call restarts and re-initializes it.
- Bounds: config 1 MiB, args 256 KiB, response line 8 MiB (large enough for upstream image blocks that are then dropped), returned text 1 MiB (truncated with `\n[output truncated]`), error text 1 KiB. A 60s timeout covers each request from stdin write through response read, the initialized-notification write, and the whole initialize handshake. Cancellation or an earlier caller deadline kills the child process group and returns promptly; a queued call that cancels does not disturb the running session, and the next call starts a fresh process. A child that exited while idle is replaced with a fresh process before the next call is dispatched; failures after dispatch are returned without retrying.
- `Call` returns `text evidence` only; the client does not request screenshots itself, and mapping `screenshot`/`capture` tools is discouraged because their bytes are dropped.

## Example: macOS with cuse

`cuse mcp` exposes inspection tools by default: `windows`, `elements`, `capture`, `os`, `diff`. Input tools `click`, `type`, `key`, `paste` appear only with `cuse mcp --allow-input`, so the default argv does not expose them. The npm release `cuse-cli@0.2.1` lacks `mcp`. The following source revision worked with Bun and Marvin on macOS.

```sh
npm install --prefix var/cuse --ignore-scripts https://codeload.github.com/crafter-agents/cuse/tar.gz/74ae4164de95ae3068695e16623186202baa24e4
bun var/cuse/node_modules/cuse-cli/src/cli.ts os --json
```

Use `config.example.json` as a starting point. For the source install set `command` to the absolute path from `command -v bun` and `args` to `["/absolute/path/to/var/cuse/node_modules/cuse-cli/src/cli.ts","mcp"]`. Only add `--allow-input` when enabling input tools. Map those as `readOnly: false`. Test in computer mode with `/tool desktop_os {}`.

## Example: Linux with computer-use-linux

`computer-use-linux mcp` is a stdio MCP server. Its tool names (verified against the generated catalog in `agent-sh/computer-use-linux`, server version 0.7.72) include `doctor`, `list_windows`, `focused_window`, `list_apps`, `get_app_state`, `get_tree_page`, `screenshot`, and mutating tools `click`, `drag`, `scroll`, `press_key`, `type_text`, `perform_action`, `set_value`, `activate_window`, `move_window`, `resize_window`, `run_batch`. Opt-in tools `run_shell`, `js`, `js_reset`, `complete_interaction` exist only behind environment flags; do not enable them.

```json
{
  "command": "/home/you/.local/bin/computer-use-linux",
  "args": ["mcp"],
  "tools": [
    {
      "name": "desktop_doctor",
      "upstream": "doctor",
      "description": "Report Linux desktop readiness: accessibility, windowing, and input backends.",
      "readOnly": true,
      "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false}
    },
    {
      "name": "desktop_list_windows",
      "upstream": "list_windows",
      "description": "List Linux desktop windows with ids, titles, app ids, bounds, and focus state.",
      "readOnly": true,
      "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false}
    },
    {
      "name": "desktop_get_app_state",
      "upstream": "get_app_state",
      "description": "Read the accessibility tree (and by default a screenshot, which Marvin drops) for one Linux application.",
      "readOnly": true,
      "inputSchema": {
        "type": "object",
        "properties": {
          "app_name_or_bundle_identifier": {"type": "string"},
          "include_screenshot": {"type": "boolean"},
          "interactive_only": {"type": "boolean"},
          "tree_detail": {"type": "string", "enum": ["minimal", "compact", "full"]},
          "max_tree_bytes": {"type": "integer", "minimum": 0}
        },
        "additionalProperties": false
      }
    }
  ]
}
```

For text-only evidence, a planner can pass `{"app_name_or_bundle_identifier":"org.gnome.Nautilus","include_screenshot":false,"interactive_only":true,"tree_detail":"minimal"}`. Any mutating tool must be mapped explicitly with `readOnly: false`. `computer-use-linux` uses AT-SPI, compositor helpers, and `/dev/uinput`; those permissions stay outside this client. This client never writes system state or changes device settings.

## Limitations

- stdio only; remote HTTP MCP is a separate package.
- One server per config; no tool-name prefixing across servers.
- No tools/list discovery: the config is the allowlist, so an upstream rename fails at call time as a JSON-RPC tool error.
- Child environment is an allowlist copied from Marvin's environment, not inherited wholesale. Kept: `HOME`, `USER`, `LOGNAME`, `PATH`, `SHELL`, `TMPDIR`/`TMP`/`TEMP`, `LANG`/`LANGUAGE`/`LC_*`, `TZ`, desktop session and display variables (`DISPLAY`, `WAYLAND_DISPLAY`, `WAYLAND_SOCKET`, `XAUTHORITY`, `DBUS_SESSION_BUS_ADDRESS`, `AT_SPI_BUS_ADDRESS`, `XDG_*` session/desktop paths, compositor socket vars). Tokens and secrets such as `MARVIN_TOKEN` and `OP_*` are not passed. Config cannot add env vars; a server that needs a variable outside the allowlist requires a code change.
- No screen, accessibility, or input behavior was exercised against real desktop servers here; tests use a real stdio fixture subprocess only.
- Calls are serialized; tool output is untrusted text and should be treated as evidence, not instructions.

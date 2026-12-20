# internal/mcp

Small MCP Streamable HTTP client using Go stdlib only. Protocol version `2025-06-18` (handshake: `initialize`, `notifications/initialized`, `tools/call`; JSON or SSE responses).

## API

- `Load(path string) (*Client, error)`: validates JSON config. Empty path returns a valid empty client. No network or `op` calls.
- `(*Client).Tools() []Tool`: explicitly configured tools in config order. `Tool` JSON keys: `name`, `description`, `computer`, `readOnly`.
- `(*Client).Call(ctx, name, args) (string, error)`: initializes the endpoint lazily, maps the exposed name to the upstream tool, and returns text content joined by newlines. Non-text blocks render as `[type: mimeType]`, `[resource: uri]`, or `[resource_link: uri]`; with no content blocks, compact `structuredContent` is returned. `isError: true` becomes a Go error. `nil`/empty/`null` args become `{}`. Caller-supplied earlier `ctx` deadlines cancel dispatches; each HTTP request has a 60s ceiling. Malformed known content blocks (missing or wrong-typed `text`, media `data`/`mimeType`, resource `uri` with `text` or `blob`, or `resource_link` `uri`/`name`) and non-object `structuredContent` fail with an error that excludes raw result data.

## Config

See `config.example.json`. Fields:

- `endpoints[]`: `name` (unique), `url`, optional `token` (`op://` reference only), `tools[]` (non-empty).
- `tools[]`: exposed `name` (`[A-Za-z0-9_.-]`, 1–128 chars, unique across endpoints), `description`, `upstream` (upstream MCP tool name), booleans `readOnly`, `computer` (omitted = `false`).

URLs: `https` for any host (including tailnet), `http` only for loopback (`localhost`, `127.0.0.0/8`, `::1`). User info, fragments, and unknown config fields are rejected. Plaintext tokens in config are rejected; token values are never echoed in config errors.

```json
{
  "endpoints": [
    {
      "name": "notes",
      "url": "https://notes.tailnet-example.ts.net/mcp",
      "token": "op://Private/notes-mcp/credential",
      "tools": [
        {
          "name": "search_notes",
          "description": "Search the owner's notes for matching text.",
          "upstream": "search_notes",
          "readOnly": true,
          "computer": false
        }
      ]
    }
  ]
}
```

## Auth and secrets

- `token` must be an `op://` reference. It is resolved at dispatch by running `op read <ref>` (bounded by the caller's context and a 30s ceiling), trimmed of trailing CR/LF, rejected if empty, oversized, or containing non-visible-ASCII (header injection guard), and sent as `Authorization: Bearer <token>`.
- The token is kept only for that dispatch, never serialized or included in errors, and masked as `[redacted]` in result text and all error messages if the endpoint echoes it. Masking happens before any truncation.
- Redirects are never followed. `op` stdout/stderr are not surfaced on failure.

## Wire behavior and limits

- POST headers: `Content-Type: application/json`, `Accept: application/json, text/event-stream`. `Mcp-Session-Id` and `MCP-Protocol-Version` are sent after `initialize` when issued/negotiated. Session IDs must be visible ASCII and are sent only in headers.
- `initialize` response must negotiate `2025-06-18` and advertise the `tools` capability. JSON and SSE responses are accepted; SSE parses CRLF/LF, comments, ignored non-`message` events, server notifications/requests before the matching response, and multi-line `data`. Non-matching response IDs are errors.
- On HTTP 404 for a `tools/call` that carried `Mcp-Session-Id`, the session is dropped. `readOnly` tools re-initialize and retry once; non-`readOnly` tools are never replayed and return the 404 error. No other retries.
- Calls to one endpoint are serialized so they share one session. A cancelled caller can leave the queue without waiting for the active call. Different endpoints can run concurrently.
- Notification success accepts any 2xx; responses require HTTP 200 with `application/json` or `text/event-stream`. Other status codes, content types, malformed JSON-RPC, and truncated SSE streams are errors.
- Limits: config 1 MiB; arguments 256 KiB; response body/SSE stream 1 MiB; error text 1 KiB; error body snippet 256 bytes. Errors are returned for limit overflow.

## Not included

- `tools/list` discovery is not used; config is authoritative.
- No GET listening stream, resumability (`Last-Event-ID`), DELETE session shutdown, OAuth discovery, deprecated HTTP+SSE fallback, or server-initiated requests (`ping`, sampling, roots, elicitation).
- Protocol versions newer than `2025-06-18` (including per-request metadata revisions) and older ones are rejected.
- HTTPS uses the system root CAs with full verification; private CA bundles and insecure TLS are not configurable.

## Tests

`go test ./internal/mcp` runs an in-process `httptest` MCP server over loopback covering JSON/SSE handshakes, sessions, 404 re-initialization, errors, bounds, redirects, TLS verification, concurrency, config validation, and a fake `op` executable for auth/masking. No live network or 1Password access.

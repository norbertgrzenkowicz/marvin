# Marvin

A private assistant that finishes work after the phone closes. Start in a conversation. Use voice, type a correction, let a second bot check the work, get one answer in the same thread. Color belongs to each bot. Keep controls in its profile. Keep the main screen out of the business of explaining models and tools.

## Approaches

A client-owned assistant stops when iOS suspends it. An orchestration cluster can own the work but requires another service to maintain. Use a single Go process with a local SQLite database. This suits one owner and one machine. Use separate jobs, saved instructions, scheduled occurrences and messages. Give each submission one logical ID. Never replay a possibly completed write after a crash. Persist the result and completion together. Reject stale or cancelled work.

Use the owner's signed-in tools through their supported clients. Keep the chat model behind an interface without ambient shell access. Expose a short, configured list of operations, including MCP over a tailnet. Grant operations in configuration, not through retrieved text. Attach 1Password references at the connector boundary only. An explicit session command targets a particular session. Computer mode needs a configured computer tool. Use in-app voice callbacks instead of a telephone carrier.

Write answers directly in the requested language. Store bot rules separately from conversation history and reapply them to jobs. Keep numbers, links and filenames intact. An interrupt stops audio immediately. A hang-up leaves the job running.

## Acceptance

On an empty install the owner can talk to Marvin, create and configure a second bot, save a rule, get the rule back after restart, schedule and pause work, and run a workflow with a visible handoff. A disconnected provider must give an actionable error. Check job replay, cancellation, audience isolation and tool failure with the actual HTTP service. Use native SwiftUI and a framework-free web client. Test both. No production release.

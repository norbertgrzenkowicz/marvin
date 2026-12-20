# Delete bot implementation plan

> **For agentic workers:** Use superpowers:executing-plans task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Delete an existing bot from its profile on both clients.

**Architecture:** Extend the transactional remove action. Reconcile the current chat, editor, drafts and calls from the server’s bot list.

**Tech Stack:** Go, SQLite, browser modules, SwiftUI, e2e.com.

**Spec:** [Delete a bot](../specs/2026-12-20-delete-bot-design.md)

## Global constraints

Keep at least one bot. Keep unrelated bots’ data. No deployment. Test only with disposable data.

## Review focus

- Deleted starter bots must stay deleted after restart.
- A saved workflow or active plan referencing a bot must not break.
- Chat, job, report, watch and memory records must be removed together.
- Cancellation preserves edits and failed requests leave a retry path.
- Remote deletion must not transfer a draft or an active call to a different bot.

### Task 1: Atomic deletion

**Files:** `api.go`, `store.go`, `bot_delete_test.go`, `docs/protocol.md`.

**Interfaces:** `POST /api/remove` with `{"kind":"bot","id":"…"}` returns `{id}` or an actionable error.

- [x] Prove missing removal and check dependency guards, last bot, data isolation and persistence with `go test . -run TestDeleteBot`.
- [x] Implement `removeBot(tx *sql.Tx, id string) error`, seed only a fresh bot list and document the contract.
- [x] Re-run the targeted tests and commit.

### Task 2: Editor and sync

**Files:** `web/{app,profile,graph/index}.js`, `web/style.css`, `ios/Marvin/{Profile,Store,Protocol,Inbox}.swift`, `ios/Tests/Contract.swift`, `e2e/tests/bots.e2e.ts`, `README.md`.

**Interfaces:** Use Task 1’s endpoint from **Delete bot**. The server snapshot controls the remaining selection.

- [x] Add a shared web/iOS journey for cancel, confirm and verifying the stored result. Exercise remote deletion with an open chat.
- [x] Implement the editor actions and reconcile removed bot state. Check narrow screens, keyboard operation and iOS navigation.
- [x] Run `make verify`, `make verify-ios`, `GOFLAGS=-p=1 make check`. Require passing tests and inspect screenshots. Commit.

### Task 3: Grok Bot quality gate

- [x] Assemble public Grok Bot references and matched Marvin web and iOS screenshots. Score ten areas with separate `agy` Gemini Helium conversations.
- [ ] Correct verified issues, run the web and native journeys, and repeat the same gate on new evidence. Require ≥9/10 mean and no blockers.

## Integration

- [ ] Independent review, resolve findings, integrate locally and retain proof.

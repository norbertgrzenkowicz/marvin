# Voice setup and readable host lists implementation plan

> **For agentic workers:** Use executing-plans. Track the steps below.

**Goal:** Reuse the browser's saved recognition models and make the actual voice and connected work clear.

**Architecture:** Keep microphone data in the browser. Gate recognition on one shared setup operation. Format host summaries on the Go host while retaining the complete underlying evidence and an explicit ID listing.

**Tech stack:** Go, browser modules, Web Speech, Node tests, compiled browser journeys.

**Spec:** [Jacek for Polish calls](../specs/2026-12-19-marvin-jacek-design.md) and the user's Firefox, `/rex` and `/sessions` screenshots. Firefox owns per-profile English and multilingual files; several concurrent writers targeted one Polish model. The saved Jacek selection alone does not establish that the engine is available.

## Global constraints

Use the existing project stack. Preserve the active database, typed fallback, ID validation, access controls and spoken reply ownership. No paid calls or deployment.

## Review focus

- Reopening or switching input modes while installing must not create parallel downloads.
- Muting, typing, hiding or ending during setup must not reopen the mic.
- A failed setup must be retryable. A stored marker alone must never count as a model.
- Show the actual fallback when a Polish bot requests Jacek.
- Keep running work visible; summarize repeated panes and completed helpers without losing IDs for authorized commands or change detection.

### Task 1: Share browser speech setup

- [x] Add `tests/voice/setup.test.mjs`: `assert.equal(installs,1)` across dictation, hang-up and reopening; `assert.equal(starts,0)` after stopping; test retry, persisted state and existing browser support.
- [x] Run `node --test tests/voice/setup.test.mjs` and check for premature listening or duplicate setup.
- [x] Add `web/voice/recognition.js` and use it in both entry points in `web/voice/index.js` and the composer in `web/app.js`. Check the browser's actual availability; serialize only missing local models. Describe persistence in `README.md`.
- [x] Run `node --test tests/voice/*.test.mjs` and verify the compiled flows. Commit the fix.

### Task 2: Summarize connected work

- [x] Add `internal/host` tests with a running child, idle helpers, identical shells and excluded targets. Expect no `ses_` or `block:` in chat, full identifiers in evidence and IDs mode.
- [x] Run `go test ./internal/host -run 'Sessions|Rex'` and verify the regressions.
- [x] Format lists at the host boundary, pass summary and evidence to `agent.go`, and document IDs mode. Check actual `/sessions` and `/rex` on a disposable database.
- [x] Run `go test ./internal/host .` and commit.

### Task 3: Identify the speaking voice

- [x] Test Polish Jacek system fallback in `speech_test.go` and `tests/voice/robustness.test.mjs`. Expect the actual host voice when known, not a generic notice.
- [x] Run focused speech and browser tests and check the missing source information.
- [x] Use actual speech engine selection to identify the fallback in the response and call. Explain the working route and original sample in the profile and `README.md`.
- [x] Run `make check`, `make verify` and `make verify-voice`, inspect the saved results, and commit.

## Integration

- [x] Request a final independent review and integrate locally.

The first review found that an interrupted Firefox download could restart after 30 minutes and a field like `token:` could consume the next ID during redaction. Tests reproduced both before the fixes. Re-review approved `9fbd844` for local integration.

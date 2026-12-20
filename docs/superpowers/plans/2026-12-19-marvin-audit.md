# Marvin voice and interaction audit implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Hear the answer during a call, keep the conversation usable across devices, and catch regressions through independent review.

**Architecture:** Keep the existing service and native clients. Work from one baseline in six independent checkouts. Each auditor reproduces issues, routes fixes to a doer, checks the result, and repeats until approved.

**Tech Stack:** Go 1.26, SQLite, browser JS and CSS, SwiftUI, e2e.com.

**Spec:** [Marvin](../specs/2026-12-18-marvin-design.md)

## Global constraints

Use temporary stores, local fixtures and existing sign-ins. Keep the monochrome surface and individual bot colors. Preserve public message IDs, test IDs, typed fallback, interruption, hang-up semantics and private bot memory. No deployment.

## Review focus

1. A rendered transcript can hide silent or stalled speech.
2. Backgrounding, retries and late events can play a reply in the wrong call.
3. Large text, a short phone screen and reduced motion can hide actions.
4. A retried or interrupted job can change state twice or lose its result.
5. Incomplete connector or provider replies must surface a recoverable failure.

## Tasks

- [x] **Voice.** Trace `web/voice/index.js`, `web/app.js`, `ios/Marvin/Voice.swift` and the job contract. Reproduce missing audio first. Have DeepSeek fix the matching call's output and hands-free recovery. Check speech onset, completion, retry, mute, interrupt and late events with `node --test tests/voice/*.test.mjs`, native checks and real synthesis.
- [x] **Functionality.** Exercise the API, schedules, bot memory, workflows and interruption through `api.go`, `agent.go`, `worker.go`, `store.go`. Pin reproduced failures in Go tests, have DeepSeek fix, run `go test -race -count=1 .` and review again.
- [x] **Internals.** Check actual usage of `internal/` packages, connector errors and resource lifetimes. Add failing cases before DeepSeek fixes. Require `go test -race -count=1 ./internal/...` and review.
- [x] **Web conversation.** Inspect the running chat, composer, call and navigation at narrow and desktop sizes. Fix verified friction in `web/style.css`, `web/ui.js`, `web/app.js` and `web/voice/style.css` with visual doers. Check keyboard, touch and reduced motion.
- [x] **Web editing.** Inspect profiles and graph interactions. Fix confirmed issues in `web/profile.js` and `web/graph/`, including scoped styles. Re-run property checks and exercise an edit on mobile.
- [x] **iPhone.** Inspect actual simulator captures of chat, navigation and profiles. Fix issues in `ios/Marvin/{Chat,Inbox,Profile}.swift`. Check large text, motion preferences and the simulator journeys.
- [x] **Integrated verification.** Ask the neighboring researcher how to preserve quality. Run `make check`, `make verify`, `make verify-ios` and a speech-specific check. Review the merged behavior against the original reports and retain evidence under `var/proof/`.

### Task 8: Polish montage voice

**Spec:** [Jacek for Polish calls](../specs/2026-12-19-marvin-jacek-design.md).

**Interfaces:** A Polish bot can persist `voice: "ivona:jacek"`. Optional `state.jacek` is `local`, `polly` or absent. On the existing `/api/speech` route prefer a configured local IVONA adapter over opted-in Polly Standard. A system fallback sets `X-Marvin-Voice: system`. Only act on a matching stored reply, never text supplied to the endpoint.

- [x] Pin routing, missing engines, speed, escaping and non-Polish isolation in Go and client tests. Confirm they fail first.
- [x] Extend `speech.go`, `store.go`, `main.go` and a focused `jacek.go` for the two explicit host settings. Verify with `go test -race -count=1 .` and a local-only command fixture.
- [x] Use the shared ID in `web/profile.js`, `web/voice/index.js`, `web/app.js`, `ios/Marvin/{Profile,Protocol,Voice}.swift`. Name the source in the profile. Link the original sample. Verify a selected voice wins over an unrelated system default, changing language clears it, and failed playback is recoverable.
- [x] Exercise the real compiled route with a local adapter, a local fixture for the actual AWS CLI, Chromium and the simulator. Keep cloud charges disabled. Re-review the integrated voice path and commit.

## Verification record

The original voice reviewer approved `2a85064`. In Chromium, two browser utterances and three host WAVs completed. Two replies recovered together played in order before listening resumed. All 19 overlapping-event scenarios passed, including retries, repeat backgrounding and hang-up. The web and simulator suites passed 11 and 8 journeys respectively.

The independent branch reviewer approved `66ae052` after rechecking the fixes to `b169964`. A queued voice retry now produces one external write. Rejected sends and cancellation keep the displayed answer aligned with replay. The connector rejected 11 malformed responses and accepted six valid controls. The final checks passed all six race-tested Go packages, 164 JavaScript tests, 11 web and eight iOS journeys. One background-queue probe hit its test deadline under concurrent load and passed unchanged in isolation.

The Polish picker and the stored-reply route passed on both clients. The local adapter used a vendor recording. The AWS CLI used a loopback fixture. Live Jacek synthesis and physical iPhone audio remain unverified. Local evidence: `var/proof/audit-20261219/verification.md`.

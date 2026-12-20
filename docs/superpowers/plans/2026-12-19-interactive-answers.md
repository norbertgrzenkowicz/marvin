# Interactive Answers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Hear the verified build change and investigate it from that message.

**Architecture:** Go derives one immutable report from a configured read. An explicit reference launches the existing saved plan. Native clients reconcile by identity.

**Tech Stack:** Go 1.26, SQLite, browser modules, Swift 6 / SwiftUI, e2e.com.

**Spec:** [Approved design](../specs/2026-12-19-interactive-answers-design.md); Neon approved subject to three recorded fixes (skipped builds, speech on overflow, default-deny reads).

## Global Constraints

Local temporary data only. No paid services. No user database or shared server. Use Rex; serialize real journeys. Keep plain messages, delegated privacy, one ID and one terminal result. No new runtimes.

## Review Focus

1. Tied timestamps across bots: match the actual reply, never the last global message.
2. Skipped watch intervals and reordered checks must not cause misleading alerts.
3. Offer reuse after a lost response must work even after the saved graph disappears.
4. A state refresh must not reset focus, source disclosure, selected workflow or draft.
5. Test builds must never fall back to the owner’s iOS port.

## Shared interfaces

- Read-only MCP configured by `-build-source marvin=build_pair` (repeatable), called with `{}`. Result `{"version":1,"scope":"app","checks":["login","checkout"],"before":{"build":82,"run":"701","results":[{"id":"login","label":"Login","passed":true},{"id":"checkout","label":"Checkout","passed":false}]},"after":...}`. Direct “What changed with my builds?” or `/compare` and Polish equivalent. Sort regressions first. Local step `/input inspect_build` calls the named configured read tool with `{"input":"..."}` containing the facts and predecessor outputs. Saved flow optional `investigate:true`.
- Assistant message optional `spoken:string`, `answer:{version:1,blocks:[{kind:"comparison",before:82,after:83,rows:[{label:"Login",before:true,after:false},...]},{kind:"sources",before:"701",after:"716"},{kind:"actions",choices:[{id:"act_<32 lowercase hex>",flowId:"...",name:"..."}]}]}`. Last block optional. Source details use the corresponding rows. Lead with `spoken`, keep full `text` for copy/search/fallback. Optional `investigation:{id,status,progress?}` on report for accepted run, even in history. Active jobs may have `progress:string`. Actions POST `/api/investigate` `{id,botId,messageId,flowId,target:83}` returns `{id}`; 409 stale, explicit refresh via new `/compare` chat message, no automatic POST. Match bot+ID. Use `data-testid`/accessibility IDs `answer-comparison`, `answer-sources`, `investigate`, `investigation-status`, `refresh-report`, `flow-investigate`.

### Task 1: Report and playback

- [x] Add `answers_test.go` HTTP outcomes for one bot/job, missing evidence, numbers, unsupported/oversize, old history, speech, watch baseline → skipped build → silence/recovery. Reproduce tie in `server_test.go`.
- [x] Run focused comparison and flow tests before the implementation.
- [x] Implement `compare` in `answers.go`, config in `main.go`, route in `agent.go`, additive storage in `store.go`, watch and atomic finish in `worker.go`, invalidation in `api.go`, stored speech in `speech.go`. Match tied replies by identity.
- [x] Re-run focused tests including `TestSpeech` and `TestWatch`; expect only verified deltas and one short utterance. Commit.

### Task 2: Explicit investigation

- [x] Add `investigation_test.go` for forged/wrong/stale, owner opt-in, ambiguity, lost ACK after deletion, cancellation, restart, dependency and concurrent choices. Verify one downstream read. Reproduce missing action.
- [x] Implement `investigate` and offer binding. Revalidate outside and inside the transaction. Reuse snapshot execution in `agent.go` with clean inputs and step progress.
- [x] `go test -race . -run 'Investigation|Workflow|Comparison' -count=1` passes. Commit.

### Task 3: Web report and opt-in

- [x] Add `tests/answers.test.mjs` rejecting malformed/unsupported/oversize details and verifying delivered speech. Run `node --test tests/answers.test.mjs` red.
- [x] Add `web/answers.js` and scoped styles; integrate `web/app.js`, `web/sync.js`, `web/graph/{index.js,model.js,style.css}`. Render native elements, stable controls on refresh, retry with original action ID, read `spoken` on every audio path. Preserve graph opt-in.
- [x] Run `node --test tests/*.test.mjs tests/*/*.test.mjs` green. Commit.

### Task 4: SwiftUI report

- [x] In `ios/Tests/Contract.swift` decode legacy, malformed, oversized and valid message fixtures, assert `VoiceReply.live(...).text == message.spoken`. Run Swift contract red.
- [x] Implement defensive decoding and actions in `ios/Marvin/{Protocol,Store,Chat,Voice}.swift`, new native view as needed. Match web identifiers and action semantics. Preserve draft, focus and Dynamic Type.
- [x] Run Swift 6 contract green. Commit.

### Task 5: Journeys and judgment

- [x] Extend `e2e/verify.mjs`, `e2e/tests/answers.e2e.ts`, `e2e/devices.mjs`, `e2e/speech.mjs` with isolated source, receiver, UI and proof. Pin missing action and unconfirmed delivery. Reject missing verification destination. Pass only ephemeral server URL to the unique test bundle.
- [x] Drive the same target from desktop, narrow touch and SwiftUI, with recipient evidence. Test stale, offline, cancellation, retry and playback. Compare text journey, preserve blind recordings including plain/silent controls. Update `README.md`, `docs/protocol.md`, `e2e/{README,CONTRACT}.md`, verification recipes.
- [x] Run `make check`, `make verify`, `make verify-voice`, `make verify-ios` serially. Inspect fresh proof as specified, separately evaluate mechanics and judgment. Record blockers and observations.
- [x] Request independent integrated review, reproduce/fix/retest findings, record evidence, then integrate only reviewed work.

## Final evidence · 19 December 2026

Reviewed implementation: `d2d5e4c..fccc068`. Neon’s three design conditions are in `58ab2a4`. The independent implementation reviewer approved `fccc068` pending a green rerun. `GOFLAGS=-p=1 make -j1 check verify verify-voice verify-ios verify-taste` exited 0. Go vet and six race-tested packages, 193 JS tests, TypeScript, graph properties, Swift 6 contract, web 12/12 and simulator 11/11 passed. No JUnit skips. Full log: `var/proof/interactive-answers/fccc068.log`.

**Observed outcomes.** Each isolated launcher restarted its own child, matched the embedded client, found both local bots, one committed write, one scheduled call and only Scout’s private rule. The intentional interrupted write stayed failed. For each completed investigation, the receiver got build 83, run 716, both changes and the first step’s unique receipt. One matching assistant reply returned to Marvin. Paths below are relative to `var/proof/`.

| Proof | Observed |
|---|---|
| `web-1797703269641-sHKNSu` | Desktop `act_c43dcdb5377dd5b9cbfe4d7c3c76ede3` → `b98f9df4`. At 320 px two attempts for `act_ef8f6d42b87f29dd0303db298e992a99` → one job, trace `50c4f4d7`, draft retained. Separately, hang-up job `2a86df41-0911-4466-a3c2-be02b6c294be` answered; cancelled `5b3e8132-2ab3-4f17-8359-4b16733fe730` did not. |
| `ios-1797703330357-FMjPrl` | `act_4891a2758f6c3f2c501f58fa584b0105` → `aa8fee98`. Dropped HTTP 200 and same-ID retry for `act_3aa7985ee94156fdd7af595d340f2d64`, then Stop during Scout: cancelled, no second step or reply. Stale action returned 409, no job. |
| `voice-1797703292685-LR32aX` | Same question: 3.714 s spoken vs 12.266 s full text. Final injected recognition → synthesis start: 23 vs 18 ms, one sample each. Four utterances with start/end, four decoded clips. Replay after 503 used `03f0882c-688f-4fb8-9f33-946013339360`, 3.650 s WAV, peak 0.764. No new submission. |
| `taste-1797703528043-RcNCBS/pairs/index.html` | Two scripted sizes: one press vs five interactions including manual context entry, both returned the expected target. Baseline client on current fixture service. Ten randomized pairs, 20 decoded videos, 18 non-silent audio samples and one quiet pair. Audio rendered separately. |

**Review fixes.** Restricted providers to tool-free generation for investigation model steps, removed delegated rules, enforced explicit reads, allowed pauses after source removal and restored same-name choices. Added contradictory-overlap and silent rerun tests. Web now reconciles offline conflicts and terminal history beyond 80 jobs. Same-ID and competing retries return the stored status. Fixed the toast over Retry and native replies behind the keyboard. A shared simulator lost foreground and its automation session; verification now owns a disposable simulator, app, session and loopback bridge.

**Language and accessibility.** The English lead identifies both directions. Polish now reports a passing test without inferring a repair. Long Polish labels wrap without split outcomes at 320 px. Checked graphite UI, reduced motion on web, native `accessibility-medium` with actual simulator readback, accessible labels, keyboard-visible results, screenshots and video frames. `keyboard.json` records a separate client-only keyboard replay: Enter opens Sources, Tab reaches Investigate, Enter submits once.

**Human check.** Review the pairs before the key. Choose A, B or tie and name the change you heard. No human preference or decision-accuracy score yet. Live providers and CI, physical microphone, routing, interruption latency, VoiceOver listening and day 7/30 outcomes remain unverified.

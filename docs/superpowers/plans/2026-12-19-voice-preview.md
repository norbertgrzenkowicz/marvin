# Test voice implementation plan

> **For agentic workers:** Use superpowers:executing-plans task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Hear the actual voice and speed before saving a bot, with the original Jacek installed locally.

**Architecture:** Reuse the host synthesis path and both clients’ call playback. Bind each preview to the editor lifetime. Keep the engine in user application support outside builds.

**Tech Stack:** Go 1.26, browser modules, SwiftUI, IVONA 1.1 and Docker Desktop.

**Spec:** [Test the bot’s current voice](../specs/2026-12-19-voice-preview-design.md)

## Global constraints

Only local male IVONA Jacek may speak. No arbitrary synthesis text, preview persistence, model runs, microphone during preview, paid requests or deployment. Use isolated databases.

## Review focus

- An unconfigured or failed Jacek must never play a substitute, even against an older server.
- The only enabled voice is the installed IVONA Jacek, regardless of recognition language, saved voice or available alternatives. Unsaved speed must immediately affect the next sample.
- Stop, dismissal and a late response must not overlap a new preview or a call.
- Preview must not save a bot or add a job, message or user-provided text.
- Genuine call, report and replay must still work with the same engine.

### Task 1: Install Jacek and provide fixed host previews

**Files:** `jacek.go`, `api.go`, `speech.go`, `store.go`, `jacek_test.go`, `speech_test.go`, `docs/protocol.md`; private user runtime.

**Interfaces:** `POST /api/speech/preview` takes `{language,voice,speed}` only; response `audio/wav` and call engine headers. `MARVIN_IVONA_JACEK` overrides the per-user adapter.

- [x] Prove missing discovery, preview and strict failure using `go test . -run 'Jacek|Speech'`.
- [x] Install the sandboxed adapter. Validate settings and reuse the restricted synthesis path for both endpoints. Make Polish default to Jacek.
- [x] Check the actual WAV, timings, stored state and failed routes. Commit and verify `go test . -run 'Jacek|Speech'`.

### Task 2: Test voice in the web editor

**Files:** `web/profile.js`, `web/app.js`, `web/style.css`, `web/voice/`, `tests/voice/`, `e2e/tests/profile.e2e.ts`.

**Interfaces:** Shared player for calls and the draft, with start, stop and completion. Use Task 1’s endpoint only for preview.

- [x] Reproduce stale or wrong playback and the missing test button. Run `node --test tests/voice/*.test.mjs` and the compiled browser journey.
- [x] Add **Test voice** / **Stop**, stop on exit and draft changes, exclude Zosia and reject substitute audio.
- [x] Check keyboard, touch, error and cancellation paths. Commit and verify the voice tests.

### Task 3: Test voice in SwiftUI and verify end to end

**Files:** `ios/Marvin/{Profile,Protocol,Store,Voice}.swift`, `ios/Tests/Contract.swift`, `README.md`.

**Interfaces:** Draft settings use Task 1’s request with the existing `SpeechSession`, no stored reply required.

- [x] Exercise the missing preview request, strict voice handling and editor journey. Check the Swift contract fails before implementation.
- [x] Implement native controls and playback cleanup. Document installation and preview.
- [x] Apply the owner's updated Jacek-only direction across both clients, the host and verification. Preserve other installations and prior voice preferences. Verify the real engine even with native voices available.
- [x] Verify `make check`, `make verify`, `make verify-voice`, Swift contract and isolated iOS journeys. Commit.

## Integration

- [x] Get an independent review, resolve findings, integrate locally and retain proof.

Independent Astra review approved `1e8fbe0`. A sign-in prompt could replace the editor while a sample continued playing. Reproduced during preparation and playback. The panel now cancels both. Re-review approved `091ac26` with no remaining findings.

Local proof in `var/proof/`:

- `voice-1797705013711-FnRIsc/speech.json`: both interruptions, 11 completed Jacek clips, 191 device voices available, zero device utterances. No overlap. Retry reused the original job.
- `web-1797705058641-VKf2fG/`: 12/12 journeys. Fixed output with Polish and English input.
- `ios-1797704142296-1jbmLg/`: 12/12 simulator journeys. Unsaved 0.7× preview, Stop, Listen and incoming report. `ios-speech.json` confirms all three engine headers.
- `voice-preview/`: 0.6/1/1.6× timings from the 2007 demo, cancellation and authenticated editor checks. The exact pizza-call release and physical iPhone audio routing were not verified.
- `GOFLAGS=-p=1 make check` passed: six Go packages with the race detector, 198 JavaScript tests, TypeScript and graph properties. Serial package execution avoided an intermittent MCP process timing failure under load.

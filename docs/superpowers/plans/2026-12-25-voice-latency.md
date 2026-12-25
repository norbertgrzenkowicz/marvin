# Voice Latency Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reduce the delay before the first spoken answer with unchanged speech and action semantics.

**Architecture:** Reuse the local synthesizer for short text. Overlap local transcription with the existing end-of-speech wait.

**Tech Stack:** Go, Web Audio, whisper.cpp, Docker, IVONA, Playwright.

**Spec:** [Voice latency](../specs/2026-12-25-voice-latency-design.md)

## Global Constraints

Preserve local-only Jacek, the speed setting, the bilingual model, call cancellation, explicit draft Send and the 600 ms silence threshold.

## Review Focus

1. A paused or corrected command must not submit early or twice.
2. Cancellation must not leak the next reply or leave a worker blocked.
3. Different voice speeds and custom installations must stay independent.
4. Broken frames and stale workers must recover through the original adapter.
5. Timing must cover real synthesis and playback on identical inputs.

### Task 1: Warm speech

**Files:** `jacek_stream.go`, `jacek_stream_test.go`, `store.go`, `speech.go`, `scripts/ivona-jacek-stream`, `e2e/conversation.mjs`.

**Interfaces:** `(*app).streamSpeech(context.Context,bot,string) ([]byte,bool)` supplies verified WAV or declines to the caller's existing adapter.

- [ ] Capture baseline end-of-input to playback in `e2e/conversation.mjs`. Add Go tests for reuse, speed changes, override, failure and cancellation.
- [ ] Confirm missing worker or repeated launch fails the tests.
- [ ] Implement a bounded length-prefixed adapter over stdin/stdout, optional for the discovered local install. Close it with the app.
- [ ] Run `go test -run 'Jacek|Speech' .` and verify byte parity and timing with the installed voice.
- [ ] Commit the warm adapter and tests.

### Task 2: Overlap recognition

**Files:** `web/voice/segments.js`, `web/voice/local.js`, `tests/voice/conversation.test.mjs`, `README.md`.

**Interfaces:** `Segments` may start a provisional decode at ten quiet frames. Final callbacks alone deliver recognized text.

- [ ] Add tests for early decode, resumption, no early submission, failures, mute, and no speculation in dictation.
- [ ] Confirm the original decoder starts too late.
- [ ] Share provisional results only for an unchanged segment and language; cancel stale work.
- [ ] Run `node --test tests/voice/*.test.mjs`. Verify the compiled app with the same recordings and Jacek in Firefox and Chromium.
- [ ] Document setup and results and commit the change.

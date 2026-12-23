# Conversational web voice implementation plan

**Goal:** Keep hearing the user during a call or dictation without extra clicks.

**Architecture:** Capture continuously in the browser, segment locally, then serialize transcription independently of the call and chat state. Keep a local recognizer warm across requests.

**Tech stack:** Go, whisper.cpp, Web Audio, JavaScript, Chromium and Firefox.

**Spec:** [Conversation](../specs/2026-12-23-conversation-design.md)

## Global constraints

Keep the current PCM API, Polish and English auto/manual choices, Jacek, explicit Send for drafts and existing job ownership.

## Review focus

1. A new phrase starts during transcription.
2. The microphone hears playback.
3. A reply arrives during a correction.
4. An old callback runs after mute, navigation or hang-up.
5. Right-button release and keyboard dismissal differ by browser.

### Task 1: Transcription

- [x] Reproduce language rejection and time repeated local transcription. In `transcribe.go` keep the model warm when supported. Verify with real Polish and English clips and Go tests.

### Task 2: Continuous calls

- [x] Test onset, pauses, interrupted playback, recovery and track shutdown. In `web/voice/local.js` separate capture from decoding. In `web/voice/index.js` keep local input active across the call lifecycle. Run `node --test tests/voice/*.test.mjs`.

### Task 3: Dictation

- [x] Test multi-phrase dictation, explicit finish, Send while pending and chat switches. Integrate `web/app.js` and run the compiled service with a disposable DB.

### Task 4: Menu

- [x] Reproduce desktop menu release, correct the row event handling in `web/app.js`, verify opening and dismissal in a browser.

### Task 5: Status

- [x] Replace the pending card with compact activity and accessible Stop. Verify one and multiple jobs and a Polish request.

### Task 6: Verify

- [x] Run clean service checks, speech overlap and timing probes. Review changes, commit reviewed paths, integrate and verify the actual build.

`GOFLAGS=-p=1 make check` ran Go package tests serially after the provider fixture missed its 500 ms process startup window under concurrent load. The race detector, JavaScript suite, type check and graph properties passed. `make verify verify-voice` passed all 16 web journeys and played 11 non-silent Jacek clips.

With Large V3 on an M1 Pro, the short Polish → English → Polish inputs in `e2e/conversation.mjs` took 668–808 ms per warm request. A recorded interruption stopped playback in 200 ms in Firefox and 214 ms in Chromium. The measurement starts at fixture playback and ends at the Web Audio stop call. It does not measure a physical microphone or speaker.

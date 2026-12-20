# Voice and reports

A call shares the bot's memory and conversation. Listening to a report leaves the microphone off.

## Sub-features

- V1: Use the typed fallback during a voice turn.
- V2: Answer or decline an incoming report.
- V3: Verify playback and hands-free turn-taking after an accepted request loses its HTTP response.
- V4: Preview the draft speed and confirm Jacek stays fixed across listening languages.
- V5: Dictate an unsent draft on iOS.

## How to get to it (user POV)

Tap the phone in the iOS chat header or beside an empty web composer. A new web chat also offers **Talk**. For incoming reports, choose **Play report** or **Dismiss**. Use **Play report** in either chat for a missed report.

## Driving it with e2e.com

Preconditions: incoming reports enabled, foreground client, no microphone required.

- **V1:** `make verify` drives `voice` → `voice-input` → `voice-send` → `hang-up`. The `Remember that …` rule must come back verbatim through chat `/recall`. A separate browser loses sign-in while sending. Check that `voice-recovery` only appears for the affected bot. Two queued `/recall` turns need distinct job IDs. If the second fails, dismiss the first, sign in, and verify that only **Retry** resubmits the second with its original ID.
- **V2 web:** `make verify` sends `Call me in 2 seconds, Ready …`. Compare `report-ready`, `web-report-playing`, `web-report-paused` and `incoming-report`. Pause, select 1.25×, confirm **Mic off**, resume and replay at 0.75×. One transcript remains.
- **V2 iOS:** `make verify-ios` exercises dismiss and listen separately. Compare `ios-incoming-report` and `ios-report-transcript`. On listen, expect **Speaking** → **Paused** at 1.25× → **Resume** → **Report finished**. Check **Mic off**, replay once at 0.75× and verify exactly one transcript. Inspect `ios-report-speaking`, `ios-report-paused`, `ios-report-finished` and `ios-report-answered`.
- **V3:** Run `make verify-voice` with Chromium and the local adapter. Open the current run's `speech.json`. Require `status: passed`, `engine: ivona:jacek` on every successful speech response and these checks:
  - `preview.request`: `/api/speech/preview` with `pl-PL`, `ivona:jacek` and speed `1.1`. `preview` and both `ivona.speech` clips must have positive duration, `ended > at`, `state: running` and `peak > 0.01`.
  - `dismissal`: when sign-in replaces the editor, both requests are aborted. Preparing audio never starts and playing audio closes.
  - `ivona`: native voices available, `deviceUtterances: 0`. Both `requests` match `answers` in order by job ID. `droppedJob` matches the second answer. Two distinct jobs, two clips.
  - `audio`: a fresh page without browser synthesis. Check three successful WAV `speechResponses` with `jobId` values matching `answers` in order. Check all three decoded clips for `state: running`, `peak` above 0.01 and `ended: true`. The last two replies arrive together after both receipts and state access are lost. `reconnectedJobs` must match their two IDs in order. For example, with answers A, B, C expect `[B, C]`. Listening restarts after A and after C, never between B and C. Clips must not overlap or end early.
  - Both paths: three recognition starts (initial plus two restarts), zero active recognizers after hang-up. On failure inspect `failure.message` and `speech-failure.png`.
  - `readAloud`: **Read aloud** and **Play summary** play two saved jobs with zero recognitions or device utterances. Check each decoded clip and the three [build reports](answers.md).
- **V4:** `make verify` opens **Edit bot**. Compare `jacek-polish` and `jacek-english-input`. **Polish voice** must show **Jacek · IVONA** with no voice picker. In `speech.json`, `preview.posts` contains only the sample endpoint, `recognitions` is zero and `unchanged` covers bots, jobs and messages. `make verify-ios` plays and stops an unsaved bot’s sample. Inspect `ios-new-bot-preview` and `ios-speech.json`: draft speed 0.7, language `pl-PL`, engine `ivona:jacek` for the preview, answer, report and explicit replay of the same job. A preview alone cannot prove live playback.

- **V5:** In `make verify-ios`, compare `ios-chat-resting` and `ios-chat-typing`. The empty composer has **Dictate message**, the filled composer has **Send**, and the header phone starts a live call. The Swift contract checks partial, final and interrupted dictation. On hardware, tap the composer mic, say a phrase and tap **Done**. Check the editable draft, no new job or reply in `/api/state` until **Send**, and one job after sending. Repeat with **×** to discard.

## Gotchas

Existing reports populate history silently at launch. Schedule after the initial state loads. Typed input checks routing. Injected recognition checks playback after a final result. Neither verifies a physical mic, output volume or Bluetooth routing. Test those on a device: speak twice, interrupt, mute, unmute and hang up. Record what you heard separately.

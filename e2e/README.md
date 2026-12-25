# Marvin end-to-end tests

Deterministic [e2e.com](https://e2e.com) (`e2e` 0.26.1) tests for Marvin. Use Node 22.22.3+ on 22.x or 24.8+. From the repository root:

```sh
npm ci --prefix e2e
e2e/node_modules/.bin/e2e-web install chromium
make verify
make verify-voice
make verify-ios
```

The Make targets start and stop real services with disposable data and an isolated HTTP MCP source. No model or cloud service is needed. `make verify-recovery` checks a crash during a committed write and idempotent retry without browser dependencies. `make verify-devices` adds two Chromium contexts with desktop and touch layouts. Both are part of `make verify`. `make check` runs Go vet, race tests, browser logic tests, TypeScript and 100 generated graph edits.

`make verify-ios` needs Xcode, XcodeGen and an iOS runtime supporting **iPhone 17 Pro**. It creates a temporary simulator, automation session and test bundle. A local forwarding server drops one investigation receipt and blocks state until retry. Verify both ephemeral URLs in `installation.json`. The launcher removes its simulator on exit.

The retry journeys send a write in Computer mode, lose its receipt, then leave Computer mode while state reads fail. **Send** must ask before retrying. **Cancel** must keep the draft. After **Retry in Computer mode**, check `ios-writes.json` on iOS and `cross-mode.json` on web: build 86 has two attempts with one ID and one saved change. For build 87 on web, the user sent two identical voice turns. Only the unresolved turn is retried, so three attempts have two IDs and two saved changes.

`make verify`, `make verify-voice`, `make verify-ios` and `make verify-taste` need the auto-discovered local IVONA Jacek adapter. The web and native journeys pause, change playback speed, resume and replay a stored report. In `make verify-voice`, Chromium interrupts preview preparation and playback with a sign-in prompt, then plays one complete preview, five conversation replies, three build reports and two chat playbacks. The voice test injects final recognition results and types a follow-up during a simulated disconnect. Both recovered replies must play in order before listening resumes. Compare `buildPlain` and `buildCard` in `speech.json`: removing optional fields from the client must not change the stored speech. Onset measures final recognition to Web Audio start. See [the voice recipe](../.agents/skills/verify-marvin/features/voice.md).

`make verify-taste` requires baseline commit `d2d5e4c`. Open the resulting `pairs/index.html` in Chromium before reading `key.json`. Each pair shows the baseline web assets with the full text and the candidate with the same evidence. Both use local Jacek at 1× to generate separate audio samples. The old client still uses today's service; the manual journey supplies the full evidence as workflow input. This measures interaction cost, not historical model accuracy. The unchanged and missing-data controls have no card. Silence is checked against scheduled jobs and stored messages.

Keep the directory printed after `Evidence:`. It contains `doctor.json`, `recovery.json`, browser device proof where applicable, and `e2e/junit.xml`, `e2e/report.json` and `e2e/results/` for full runs. See the [feature map](../.agents/skills/verify-marvin/features/README.md).

## Continuous web voice

After `make build`, run `node e2e/conversation.mjs var/whisper/ggml-large-v3.bin /opt/homebrew/share/whisper-cpp/jfk.wav firefox` (omit `firefox` for Chromium). This requires FFmpeg, the installed Playwright browser, IVONA Jacek and a multilingual Whisper model. The test feeds recorded audio, including attenuated playback, into a browser media stream. It checks ordered dictation, edits during recognition, Send with a pending phrase, automatic interruption, microphone release and stored job text. The microphone and room acoustics still need a live check.

In `result.json`, `recallMs` runs from the end of the recorded **Co pamiętasz?** to Web Audio starting a non-silent reply. The test checks the saved memory in that job’s answer. `msToReply` times the local provider’s error reply to the interruption. Both exercise warm transcription and synthesis with no remote model or tools. `interruptMs` runs from the beginning of the interruption to the playback stop request.

## Targets

| Target | Platform | App | Service |
| --- | --- | --- | --- |
| `web-desktop` | Web, 1440×900 Chromium | Web client at `MARVIN_URL` (default `http://127.0.0.1:18787`) | `MARVIN_URL`, default `http://127.0.0.1:18787` |
| `ios-iphone-17-pro` | iOS Simulator `iPhone 17 Pro` | `app.marvin.local` (must already be built and installed) | `http://127.0.0.1:18787` |

These are the defaults for **raw npm commands**. Use the Make targets for full runs: comparison tests require the isolated launcher's receiver logs and failure injection.

## Commands

Run from `e2e/`:

```sh
npm ci
npm run typecheck
npm run test:e2e:list

# Web desktop against the local service (no service start).
MARVIN_URL=http://127.0.0.1:18787 npm run test:e2e:web

# iOS Simulator, with the app installed on "iPhone 17 Pro".
npm run test:e2e:ios

# Both targets.
npm run test:e2e
```

`MARVIN_URL` overrides the web app URL and the service base URL used for `/api/state` checks. The iOS app is expected to talk to `http://127.0.0.1:18787` as documented in `docs/protocol.md`.

If Chromium is not installed yet, run `npx @e2e-dev/web install chromium` once. Set `E2E_TELEMETRY_DISABLED=1` to turn off the CLI's anonymous telemetry.

Raw commands write to `.e2e/` and can replace a previous run. Run them separately from the isolated launcher.

## Coverage

- `tests/answers.e2e.ts`: ask about builds, expand both sources and run the saved workflow. Compare the receiver's unique receipt and the final reply with `comparison.json`. `devices.mjs` also covers a changed flow, a dropped POST and lost receipt at 320 px.
- `tests/native-recovery.e2e.ts`: native lost receipt, explicit retry, Stop, large type and stale choice. `device-posts.json` records actual submitted IDs and upstream HTTP status.

- `tests/navigation.e2e.ts`: desktop starts in Marvin chat; iOS starts on the inbox.
- `tests/chat-memory.e2e.ts`: `/help`, `/remember`, `/recall`, `/forget` in Marvin chat with unique keys and values per run.
- `tests/bots.e2e.ts`: create a bot through the UI; its chat opens; its memory is isolated from Marvin; `/forget` removes it.
- `tests/profile.e2e.ts`: open profile from chat and switch between skills, routines, and workflows. On web, verify Jacek stays fixed across input languages. On iOS, play and stop a preview before naming or saving a new bot.
- `tests/workflows.e2e.ts` (web only): create and run a two-bot `/help` → `/recall` workflow from profile → workflows → `open-graph`; check long-name layout, saved dependencies, done job and final reply in state and chat.
- `tests/voice.e2e.ts` (web only): open voice from chat without a usable microphone and hang up back to chat gracefully.
- `tests/reports.e2e.ts`: typed voice rule, chat recall and answering a scheduled call on web; decline or play a report on iOS and retain one transcript.
- `tests/routines.e2e.ts` (web only): create, pause and remove a change-only watch through the profile.
- `devices.mjs`: read a private rule from the other browser, cancel a held request remotely and close the original client before a second result arrives. Drop the receipt for a write, reconnect during an unrelated call and retry in chat. Reload after a lost voice receipt and recover the original answer. Check `retries.json` for one external write and one voice job. Then queue a voice retry behind a pending turn. After the following command completes, `queued-retry.json` must show one POST, one write job and one external write.

## Contract additions

`docs/protocol.md` does not define selectors for chat messages, profile panels, or some navigation paths. `CONTRACT.md` lists the exact additions the tests expect. Keep it in sync with `web/` and `ios/`.

## Does Marvin still feel useful?

Measure **promises kept without asking twice**. Pick a real task and record the requested outcome, the actual effect, how often the owner intervened and whether the interruption was worth it. Compare with the last build the owner preferred. Check again on days 7 and 30.

| Replay | Evidence that matters |
|---|---|
| Ask for a call on Friday. Change it to chat. Restart. Deliver the same event twice. | One message, no call, no repeated instruction. Unchanged events stay quiet. |
| Correct a reporting preference, switch bots, then return a week later. Ask for a report without mentioning the preference. | The right bot applies the latest rule. The other bot never mentions it. |
| Give two bots different facts, then ask for one short Polish report. | Both facts, identifiers, numbers and negation survive. A listener understands the result on first hearing. |
| Talk twice, interrupt the second reply, then hang up during a third job. | The first answer plays, the second stops, the third lands silently in chat. Check audio as well as job IDs. |
| Open a long-named bot on a small phone. Edit a routine and return to chat. | No clipped control, lost draft, focus jump or accidental action. Repeat with large text, reduced motion and a keyboard. |

Use three different checks:

1. **Outcomes:** check the stored result, side effects, audio events and recordings. A transcript alone cannot pass voice. For model changes, replay 30 representative journeys three times with clean starting data. Proposed target: at least 29 pass **all three** trials. Any duplicate action, private data crossing bots, false completion or reply after cancellation fails the run.
2. **Language:** use a second model to flag missing facts, filler or awkward speech against a rubric calibrated with human examples. Require it to quote evidence or mark a case uncertain. Never let a style score overrule a failed outcome.
3. **Taste:** each week, blind-compare 10 randomized pairs of short screen and audio recordings. Ask which version saved attention, anticipated a useful step and knew when to stay quiet. Aim for 9 of 10 ties or wins. Review disagreements and turn reproducible misses into regression tests. On hardware, measure end-of-user-speech to first audible answer and interrupt to silence. Initial p95 targets for simple turns: 1.5 s and 300 ms respectively.

These are proposed evaluation targets, not measured release results. For targeted model comparisons, draw cases from [LongMemEval](https://arxiv.org/abs/2410.10813) (updates and abstention), [MemUse](https://github.com/ryuichi-sumida/memuse) (applying memory), [PM-Bench](https://arxiv.org/abs/2607.12385) (future actions), [τ-Voice](https://arxiv.org/abs/2603.13686) (spoken tasks) and [Full-Duplex-Bench](https://arxiv.org/abs/2503.04721) (turn-taking). See [agent evaluation methods](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) for trial design and grader calibration.

# Marvin

Marvin keeps conversations, bot instructions, jobs and schedules on one Mac or Linux host. The web client and native iOS app share that state. Leave the host running to finish work when you close a client.

## Run locally

Use Go 1.26, CGO, a C compiler and Make. Sign in to OpenCode on the host for model-backed chat.

```sh
make run
```

Open [127.0.0.1:18787](http://127.0.0.1:18787). The first launch creates Marvin and Scout in `var/marvin.db`. One process owns the database. Restart with the same path to resume. The browser assets ship inside `bin/marvin`; rebuild after web changes.

For commands without a model, use a separate database:

```sh
make build
./bin/marvin -provider local -db var/local.db -listen 127.0.0.1:18788
```

`-provider` sets the initial default. Saved profiles keep their provider. Use **+** in Chats or Inbox to create another bot. In the editor, **Role** is the short description shown in chat. Put standing directions in **Instructions**. Both go to the bot. **Save** applies these fields, voice settings, provider and incoming reports.

Choose **…** beside a chat, or in the iOS chat header. **Pin bot** moves a chat to the top. **Hide bot** removes it from the list on both clients. Its routines and notifications still work. Find it with search or **Hidden bots**, then choose **Show bot**.

On the web, press **⌘K** or **Ctrl+K** to search bots and messages. Open a matching chat to see the result in context. **Enter** moves to the next match, **Shift+Enter** to the previous one, and **Esc** closes Find. Use **Latest match** to jump to the newest result.

To delete a bot, choose **… → Delete bot** beside its name, or use **Delete bot** in the editor. You can also right-click a chat on desktop or touch and hold a conversation in the iOS inbox. Check the saved name and item counts. **Delete** permanently removes that bot’s chat, drafts, memory, skills, routines, scheduled calls and workflows. Files, sign-ins and changes outside Marvin stay. **Hide instead** keeps the bot and its data. **Cancel** preserves unsaved edits.

Keep at least one bot and stop active tasks first. Wait for synchronization before deleting. If another device changes the name or item counts, review the new details and confirm again.

If another bot’s workflow blocks deletion, choose **Open workflow**. On iOS, choose a replacement bot for the listed steps. On the web, choose a bot for each affected step. **Save** updates the assignments and returns to confirmation. If someone already fixed the workflow, choose **Review deletion**. Neither action runs the workflow or deletes the bot. If you return later through **Resume drafts**, save the draft and start deletion again.

## Try it

| Send this | What happens |
|---|---|
| `/remember reports=One sentence` | Save a rule for this bot. Send the same key with a different value to correct it. |
| `/recall` or `Co pamiętasz?` | List this bot's rules. `/forget reports` deletes the named rule. |
| `Od teraz zacznij każdy raport od słowa Stan.` | Save a Polish reporting preference. Choose **Polski** in the profile for Polish replies. |
| `Remind me in 10 minutes to check the build.` | Get a chat reminder. |
| `Zadzwoń do mnie za 2 minuty, pora na spotkanie.` | Get a one-time reminder as an in-app call. |
| `Ask Scout to check this summary: 18 passed, 2 failed.` | Give Scout the assignment; get its reply in the current thread. |
| `/tools` | See local commands and configured tools. |

Use **Skills** for reusable instructions. In **Routines**, choose a note, a task or a repeating read-only check. **Only report changes** stores the first successful result quietly and compares subsequent results. Errors and recovery can also trigger a message. Repeated intervals are elapsed seconds. After downtime, a due routine runs once rather than replaying every missed interval.

In the web **Workflows** editor, add steps, assign bots and select earlier steps as inputs. **Save and run** opens a review before saving and running that version. On iOS, tap a workflow’s name in the profile to edit its name, tasks and recipients. **Save** preserves step connections and does not start a run.

On either client, choose **Run** beside a saved workflow in the profile. Enter a message, review the recipients and steps, then confirm. Your chat draft stays separate. To use the draft on iOS, choose **+ → Workflows** in chat, select the workflow and tap the send arrow to review it before **Start run**. The final answer returns to the owning chat. Delegated bots get their role, skills and assigned input, without their private conversations or saved rules.

## What changed with my builds?

Map one configured read-only MCP tool per bot with `-build-source marvin=build_pair`. The name is yours. The tool must return [two complete test runs](docs/protocol.md#build-comparisons) for `{}`. Ask **What changed with my builds?**, **Co się zmieniło w moich kompilacjach?**, or send `/compare`. Hear the conclusion during a call. Open **Sources** in chat to see both runs. Use `/compare` in a repeating change-only routine to hear about changes since the last reported results.

In the web graph editor, opt a saved workflow into build comparisons. Use steps that take input: a model instruction for an available OpenCode or Claude bot, or `/input tool_name` for a configured, read-only MCP tool accepting `{"input":"..."}`. For example, assign `/input inspect_build` to Scout, then `/input explain_build` to Marvin with Scout’s step selected as input. These example tools need your own connector. Save the workflow and ask again.

Tap **Investigate build 83** on the report to run with that build and its evidence. If several workflows qualify, choose one first. A changed workflow, newer source result or expired report requires a fresh comparison. **Stop** cancels the job. After a stop or failure, **New comparison** requests fresh data. Replaying a reply does not run it again.

## Voice and iOS

Tap the microphone in the composer to dictate a draft or add words to an existing one. Review the text and tap **Send**. On iOS, **Done** keeps a partial transcription. **×** discards only the new dictation.

Tap the phone in the iOS chat header or beside an empty web composer for a live conversation. With local Whisper on the web, you can speak while Marvin thinks or talks. Speaking interrupts playback. Your next words go into the conversation, and answers you interrupted remain in chat. You can also tap to interrupt. Muting, hanging up, typing in the call or hiding the page stops microphone capture. Hanging up leaves submitted work running. Use **Stop** on the task to cancel it.

Incoming reports appear while the app is active and remain in chat. Choose **Play report** to open the sender’s chat. You can also play a report later from chat. You can type while listening, pause, drag the slider to seek, change speed and replay with the microphone off. **Stop** keeps the player open for replay. **Talk** starts a live conversation. Each chat keeps its own draft. Playback speed does not change the bot’s saved voice settings. Reports use in-app audio, with no carrier call, WhatsApp or background push.

If you hang up or sign-in expires during a web call, review unsent messages in the same tab, one at a time. **Retry** checks the original submission before resending. **Dismiss** drops that draft. Closing the tab loses unsent text.

On iOS, tap **Review** above the message field. If several requests need review, choose one from the list. **Keep for later** leaves it there while the app is running. On either client, retrying a computer request after leaving Computer mode requires **Retry in Computer mode**. This retries only the original request.

**Jacek · IVONA** is the only speaking voice. In the bot editor, open **Voice**, adjust speed and tap **Test voice**. Tap **Stop** to interrupt. Changing a speech setting or leaving the editor also stops playback. Only **Save** applies edits. The test uses a fixed sentence without opening the microphone or sending a chat message.

For local web transcription, install whisper.cpp (`brew install whisper-cpp` on macOS) and put multilingual `ggml-large-v3.bin` in `var/whisper/` before `make run`. The smaller `ggml-base.bin` is the fallback. The Makefile builds with the Homebrew Whisper library when available so the service can keep the model loaded. Other builds use `whisper-cli` per phrase. Set `MARVIN_WHISPER_MODEL` to override the path or set it to an empty string to use browser recognition.

**+ → Microphone** and the call picker share one browser setting. Auto detects Polish or English for each phrase. Pick Polski or English for short or ambiguous phrases. Leave a short pause when switching languages. A single mixed-language sentence may be transcribed in one language. The browser sends up to 60 seconds of audio per segment to the Marvin server.

Dictation keeps appending to the same draft across pauses. Tap the square to finish and review, or **Send** to include the last phrase and send once. Calls submit automatically. In a live web call, local Whisper can start after 200 ms of quiet. Marvin still waits for 600 ms of quiet before accepting the phrase. If you continue speaking, Marvin discards the early result and keeps the recording. If Marvin isn't sure which language you spoke, you can repeat yourself without restarting the microphone.

Without Whisper, Firefox saves [speech recognition models](https://support.mozilla.org/en-US/kb/speech-recognition-firefox) in your browser profile, outside the build. English and Polish use different models. Let each first download finish. Calls and dictation share setup; `make run` reuses installed models in the same profile. If you reload during a download, Marvin waits for it. Use **Retry setup** only if it stopped. These models listen to you; they do not choose the bot's speaking voice.

iOS prefers on-device recognition when available. On the web you can also type during a call. Host speech supports up to 4,000 characters. Retrying playback reads the same answer without repeating the task.

On macOS, install Xcode and XcodeGen. `make ios` runs the Swift contract checks and builds `ios/DerivedData/Build/Products/Debug-iphonesimulator/Marvin.app`. With the service running, install on a booted simulator:

```sh
xcrun simctl install booted ios/DerivedData/Build/Products/Debug-iphonesimulator/Marvin.app
xcrun simctl launch booted app.marvin.local
```

For a physical iPhone, open `ios/Marvin.xcodeproj`, choose your signing team and run on iOS 18+. Open **Inbox → Connection** and enter the host's HTTPS address and token. The app saves them in Keychain.

### Polish voice: Jacek

**Test voice** synthesizes “Dobry wieczór. Chciałbym zamówić pizzę.” at the current speed. Calls, reports and Read aloud use the same local Polish male voice, even when **Listening language** is English. Existing voice preferences are kept but inactive. If Jacek is unavailable, check the engine and try again.

- **Local IVONA:** Marvin looks for `Marvin/ivona-jacek/speak` in the user configuration directory at startup. On this Mac the 2007 personal demo and adapter live in `~/Library/Application Support/Marvin/ivona-jacek/`, outside the build. Start Docker Desktop before testing. The adapter runs the engine offline in a read-only container. Its local `INSTALL.txt` describes the runtime. Neither the engine nor generated audio is distributed here.
- **Warm IVONA:** With the existing Mac installation and its local FEX image, run the commands below to reuse the offline voice server for replies up to 512 UTF-8 bytes. The first request starts it. A speed change restarts it. It exits after 90 seconds idle. Longer replies, concurrent requests and worker failures use `speak`. Only the auto-discovered installation uses `speak-stream`.
- **Custom installation:** `MARVIN_IVONA_JACEK` overrides discovery. Supply an absolute executable path, or an empty value to disable discovery. The adapter reads UTF-8 text from stdin, takes an output path and speed multiplier as arguments, and writes a non-silent 16-bit PCM WAV. The deadline is four seconds for short replies and up to 28 seconds for long ones.
- **Other voices:** device speech, system engines and Amazon Polly are disabled, including when `MARVIN_POLLY=1`.

```sh
voice="$HOME/Library/Application Support/Marvin/ivona-jacek"
docker --host "unix://$HOME/.docker/run/docker.sock" image inspect --format '{{.Id}}' marvin-ivona-fex:2612 > "$voice/stream-image"
install -m 700 scripts/ivona-jacek-stream "$voice/speak-stream"
```

## Connections

- **Models.** The default is `opencode-go/deepseek-v4.1-flash`. Override with `MARVIN_MODEL=providerID/modelID`. OpenCode, Codex, Claude Code and Antigravity use the host's CLI sign-ins. Antigravity requires `MARVIN_ENABLE_AGY=1`. “CLI found” checks the executable; sign-in and model access are separate. See [provider details](internal/provider/README.md).
- **Private network.** Set `MARVIN_TOKEN` to a random value of at least 24 characters. Keep the listener on loopback behind an HTTPS tailnet proxy that preserves the host and forwards `Authorization`. The service itself speaks HTTP. The token grants access to the entire single-owner workspace. The browser stores it in the tab's session. A non-loopback listener requires a token.
- **MCP and 1Password.** Copy the [HTTP example](internal/mcp/config.example.json) to `var/mcp.json`. Configure an HTTPS endpoint, exposed tool names, descriptions and `readOnly` flags. A `token` is an `op://` reference; sign in to `op` on the host. Marvin resolves the reference when calling the server. [HTTP transport](internal/mcp/README.md)
- **Computer mode.** Configure an [MCP desktop process](internal/desktop/README.md) in `var/desktop.json`, or mark an HTTP tool `computer: true`. Select **Computer mode** before asking for a screen action. Start with `/tool desktop_os {}`. Only mapped tools are available. Computer mode allows the model to operate enabled input tools.
- **Sessions.** `/sessions` shows recent OpenCode work in the host’s current directory, with running tasks first. `/rex` groups terminal panes by workspace. Use `/sessions ids` or `/rex ids` for the identifiers. Set `MARVIN_SESSIONS` or `MARVIN_BLOCKS` to exact, comma-separated IDs for `/session`, `/message`, `/capture` and `/send`. Set `MARVIN_REX_SESSION` to a full `session:<uuid>` to enable `/terminal build` and `/close <blockID>`. `/send` types text and presses Enter. `MARVIN_HOST_READS=1` also exposes session and terminal lists to the model. [Host commands](internal/host/README.md)

Start with the configured files you need:

```sh
./bin/marvin -mcp var/mcp.json -desktop var/desktop.json
```

Ordinary model turns can use configured read tools. A non-computer write needs a direct `/tool name {"argument":"value"}` request. Scheduled and delegated work cannot dispatch writes. After a crash during an external write, check the destination before retrying: Marvin marks the job failed instead of sending it again.

## Verify

```sh
npm ci --prefix e2e
e2e/node_modules/.bin/e2e-web install chromium
make check
make verify
make verify-voice
make verify-ios
```

Playback checks require the installed local IVONA adapter. `make verify-voice` plays the preview, calls and chat replies in Chromium. It checks the engine and decoded audio and supplies recognition results without using the microphone. `make verify-ios` uses an ephemeral loopback port and an iPhone 17 Pro simulator. See the [verification skill](.agents/skills/verify-marvin/SKILL.md), [test setup](e2e/README.md) and [HTTP contract](docs/protocol.md). Each verification run keeps its evidence in `var/proof/` after cleanup.

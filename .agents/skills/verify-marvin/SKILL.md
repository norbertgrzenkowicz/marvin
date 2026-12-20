---
name: verify-marvin
description: Use when verifying Marvin's web or native iOS client, testing job recovery, or investigating lost replies, duplicate actions, bot memory, voice calls, schedules and workflows.
---

# Verify Marvin

Prove a user action and its stored result against the compiled service. Start with the [feature map](features/README.md). Use a new database for every run.

## Launch

From the repository root, use Go 1.26 with CGO, a C compiler, Make and Node 22.22.3+ on 22.x or 24.8+. For the web suite:

```sh
npm ci --prefix e2e
e2e/node_modules/.bin/e2e-web install chromium
make verify
```

Install dependencies once per checkout or lockfile change. Each Make target rebuilds `bin/marvin`. [The launcher](../../../e2e/verify.mjs) creates SQLite and an HTTP MCP fixture, clears inherited `MARVIN_*` settings, runs local commands, and drives the app. Expect **two** `Ready:` lines: it kills only its child during a pending write and starts a second process against that database.

## Doctor

On each launch the read-only check immediately before `Ready:` takes the child's actual URL, gets `/api/state`, checks Marvin and Scout use `local`, finds `release_status`, and compares `/app.js` to the checkout. Read `doctor.json` from the directory printed after `Evidence:`. Require `clientMatches: true`, both bots and the second PID. A listening port alone proves nothing.

## Drive

| Target | User path |
|---|---|
| `make verify` | Recovery, two independent browsers, desktop e2e.com journeys |
| `make verify-devices` | Recovery, keyboard and touch, cancel from the second client, hang up and reload |
| `make verify-voice` | Chromium: two preview interruptions, one full IVONA preview, eight replies and two chat playbacks. Plays sound. |
| `make verify-taste` | Ten blind screen and audio pairs. See [build answers](features/answers.md). |
| `make verify-recovery` | Real process crash, retry, private rule, one scheduled report. No npm install needed. |
| `make verify-ios` | Recovery, Swift checks, Xcode build, native e2e.com journeys |

Playback requires a local IVONA Jacek adapter. The launcher clears `MARVIN_*` overrides, so use the auto-discovered adapter. iOS needs macOS, Xcode, XcodeGen, `npm ci --prefix e2e` and a runtime supporting **iPhone 17 Pro**. The launcher creates a disposable device and a dedicated automation session. Verify the app's ephemeral forwarding URL and the child's URL in `installation.json`. Never connect to a development listener. Run one suite at a time.

## Evidence

Require exit 0. Open the **current run’s** `var/proof/<target>-<time>-<suffix>/` after teardown:

- `recovery.json`: one external effect for build 83; job `write` failed with a check-before-retry reply; one `call` message. Only Scout remembers `report: brief`.
- Web/devices: read `devices.json` and compare `phone-stop.png`, `desktop-stopped.png` and `phone-after-close.png` by job. Check no late reply for the cancelled job. Check `retries.json` for one write after a lost response and `voice-retry.png` for the recovered answer.
- Voice: inspect `speech.json` for `ivona:jacek` responses, the recovered job ID, eleven non-silent decoded clips and zero device utterances. See [voice evidence](features/voice.md). A transcript or a **Speaking** label alone cannot prove playback.
- Web/iOS: open `e2e/junit.xml` and `e2e/results/*/attempt-*/screenshots/`. Require actual test cases with zero failures, errors and skips. Inspect the matching screenshots; read `trace.md` for a failed journey.

Report the command, feature and entry point, observed result, proof path and any unverified surface. The launcher uses a local MCP fixture. `verify-voice` injects recognition results, leaving sound output real. A phone-sized browser is not SwiftUI.

## Cleanup and common mistakes

The launcher closes its processes and sockets, removes its temporary database, uninstalls its unique test bundle and shuts down only a simulator it booted. Keep `var/proof/`. If interrupted, check PID, arguments and port against the run before stopping your child. Never kill by name. `make run` and the raw npm test scripts can reach the owner's database; use the targets above. `make check` covers races, logic and types, not UI behavior.

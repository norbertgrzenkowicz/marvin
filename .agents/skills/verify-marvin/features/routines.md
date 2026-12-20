# Routines

Reminders deliver a note. Change watches check a source and stay quiet until its result changes.

## Sub-features

- R1: Schedule a repeating check, pause it and remove it.
- R2: Suppress the initial baseline and repeated results.

## How to get to it (user POV)

Open the bot's profile → Routines. On web, use **Set a reminder**, Actions → **New reminder**, or Chat options → **Routines**. Chat accepts `/remind 10m Check the build`.

## Driving it with e2e.com and Go

Preconditions: a configured read-only source. The launcher supplies `release_status`.

- **R1:** `make verify` drives `profile` → `routines` → `new-routine`, selects **Only report changes**, enters `/tool release_status {}` and saves. Disable the watch: `paused-watch` must show the paused switch and the change trigger. The test removes the routine and verifies its absence.
  - `make verify-ios` opens **Profile → Routines** and switches off **Daily review** while the bridge rejects state refreshes. Compare `routine-active` and `routine-paused`. Check `enabled: false` on the service and **Paused** in the app before restoring sync. Switch it back on and verify `enabled: true`. Web verification also reopens the Routines tab during the outage.
  - In **Evening review**, switch off **Enabled** and **Save** with state reads blocked. Reopen, save again and check **Paused** and `enabled: false` both times. See the “pause saved in the editor” case in `e2e/junit.xml`. In `routine-editor`, **Delete routine → Cancel** keeps **Daily review**. Block reads again. Confirm deletion and check that the row disappears on the service and in the app. Web verification creates and removes **Daily brief** during a read outage. Check the saved `routine` in the response with `go test . -run TestRoutineReceiptReturnsPersistedRoutine`.
- **R2:** `go test . -count=1 -run 'TestWatchSuppressesBaselineAndRepeats|TestPauseSupersedesRunningCheck'` feeds four observations; only the change should deliver. A result returned after pause is discarded.

## Gotchas

A one-off task cannot be a change watch. Repeats start at 60 seconds. The Go checks advance a clock and supply fixture observations; they do not prove a live external service changed.

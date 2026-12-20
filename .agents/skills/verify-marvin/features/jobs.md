# Work across devices

Closing the client leaves a task running. Stopping it prevents a late reply. A crash during a write must not send it again.

## Sub-features

- J1: Recover a private rule and scheduled report without repeating a write.
- J2: Stop a desktop voice job from a second device.
- J3: Hang up and read the finished job on another client.
- J4: Retry a message when the server accepted it but the client lost the response.

## How to get to it (user POV)

Open the same bot on two clients. Send from chat or a call. Use Stop task on web or Cancel on iOS. Hang up closes only the call.

## Driving it with Node (Chromium for J2–J4)

Preconditions: Go, CGO, Make and Node for J1. Install the web dependencies only for J2–J4. The isolated launcher owns the process and supplies the external MCP source.

- **J1:** `make verify-recovery` sends a voice rule to Scout and `/tool save {"build":83}` to Marvin. It kills the process after the fixture records the change, restarts and resubmits the same IDs. `recovery.json` must show one effect, an uncertain outcome in chat, Scout's rule and a single report.
- **J2:** `make verify-devices` includes J1. The desktop uses `voice-input` and `voice-send`. The touch client taps **Stop task**. Compare `phone-stop.png` to `desktop-stopped.png` and the `cancelled` job in `devices.json`.
- **J3:** The same run uses `hang-up` on the next job, closes the desktop and releases the delayed tool. Require a single **Approved build 83** in Marvin after reloading the phone (`phone-after-close.png`) and no reply to J2.
- **J4:** `make verify-devices` drops two HTTP responses after the service accepts the requests. Switch bots before retrying a computer-mode write; reload before retrying `/recall` in a call. `retries.json` should show `writes`, `writeJobs` and `voiceJobs` all 1, and `visible` true. Inspect `voice-retry.png` for **timezone: Warsaw**.

  - Check `cross-mode.json` from `make verify-devices`. With state reads failing, leave computer mode and retry build 86 in chat. Expect attempts `[A,A]`, one write. Queue two identical build 87 writes in a call, lose both responses, receive only the first reply, hang up and retry in chat. Expect `[B,C,C]`, two writes. The last request must match the preceding ID, channel and payload in each case.
  - In `make verify-ios`, inspect `pending-requests` after losing receipts for a Computer write and a profile workflow. Choose the workflow, keep it for later, reopen it and retry. The write and draft must still be there. After **Retry in Computer mode**, check `ios-writes.json` for two identical submissions and one effect for build 86. The workflow and write each have one stored job.

## Gotchas

An HTTP 200 on submission is a receipt, not success. Match `jobId`, role and bot; Scout already has a similar report from J1. The failed write is intentional. Check the effect count independently.

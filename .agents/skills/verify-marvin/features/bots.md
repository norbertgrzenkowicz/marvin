# Bots and memory

Each bot has a separate thread, profile and set of rules.

## Sub-features

- B1: Create a bot and open its chat.
- B2: Save, recall, correct and forget a rule.
- B3: Inspect memory, skills and routines in the profile.
- B4: Cancel or confirm deletion and reconcile other open clients.
- B5: Pin, hide and show a conversation without deleting it.

## How to get to it (user POV)

Use **+** in Chats or Inbox, or open a bot. Tap its name to edit the profile. Rules also come from voice, chat or **Memory**. The web Actions menu has **Save a rule**.

## Driving it with e2e.com

Preconditions: fresh local bots; use the same test target throughout a journey.

- **B1:** `make verify` or `make verify-ios` drives `new-bot` → `bot-name` → **Create**. `composer` opens and `/help` answers in the newly registered bot. Inspect `bot-created-chat`.
- **B2:** The same runs send `/remember`, `/recall` and `/forget` through `composer` → `send`. Compare `bot-isolation` and `chat-memory-roundtrip` with the bot-scoped state assertions. `go test . -run TestCorrectionAndForgetSurviveRestart -count=1` additionally checks replacing a named value across restarts.
- **B3:** The profile journey opens `profile` → `skills`, `routines`, `workflows`. Only the selected panel should remain visible. Inspect `profile-workflows`.
- **B4:** On a disposable bot, open `profile` → **Edit bot** (web) → `delete-bot`. In `delete-confirmation`, check the saved name and memory count. Cancel and check the draft and saved rule. Reopen, choose **Hide instead**, then **Show bot**. The iOS bridge holds the placement receipt and rejects state refreshes. Expect **Hiding…** with **Delete** disabled, then **Show bot** in the editor even before sync recovers. `/api/state` must show the hidden bot with its original memory.
  - Use `make verify-devices` for `phone-*` and `make verify-ios` for `ios-*`. Assign Scout’s **Morning check** step to Atlas before opening deletion. `phone-linked-workflow` and `ios-linked-workflow` show the dependency with no **Delete**. Add the dependency after confirmation opens instead: the server rejects removal with 400 and `blockingFlowId`. Check `phone-delete-blocked` and `ios-delete-blocked`.
  - **Open workflow** → change the affected steps to Scout → **Save**. Only those assignments can change. On web, `node-task` must be disabled and `remove-node` absent. Check `phone-workflow-fix`, `ios-workflow-fix`, the original owner, unchanged `/help` task and no run or removal. Both clients return to the named confirmation. Cancel to recover unsaved edits. Deletion requires a separate **Delete**. Check `after-delete` and `/api/state`.
  - Use `options-<id>` for the inbox menu. Web verification also checks expired login, keyboard confirmation from the desktop context menu, and a 320px phone editor closing on remote deletion. Native verification removes a bot before delivery of its creation receipt. `go test . -run TestDeleteBot` checks restart and rollback.
- **B5:** Both clients drive `options-<id>` → **Pin bot** → **Hide bot**. Expand `hidden-bots`, select **Show bot**, then check the bot’s original rule. Compare `inbox-pinned` and `inbox-hidden`. `go test . -run TestBotPlacement` checks persistence and stale edits.

## Gotchas

Use role `button` and exact name **Create** for a new bot or **Save** for edits. SwiftUI can expose multiple elements with the same identifier. A forgotten value may remain in an old message. Check the latest `/recall` and current memory. A rename after confirmation opens must return 409 and leave the bot intact. Choose **Review new name** to see a new confirmation.

In the iOS proof, `ios-removals.json` records three attempts on the same disposable bot: blocked by a workflow (400), stale name (409), then successful removal with the new name (200). Neither Cancel nor Hide should submit a removal. On a narrow web screen, open **Voice**. **Save** must stay in view. A rejected save must show the error and keep the typed name.

# Test contract additions

`docs/protocol.md` is the base contract. These additions are required by the deterministic tests in `tests/` and are **not** specified there yet. Web places them on `data-testid`; iOS uses the same string as the accessibility identifier.

## 1. Chat message elements

| Test id | Element |
| --- | --- |
| `message-user` | One per user message in the bot's chat transcript. |
| `message-assistant` | One per assistant message in the bot's chat transcript. |

Requirements:

- For plain messages put the test id on the text itself, excluding role, bot name and time. For a supported comparison, web uses the report bubble with `data-job` and iOS uses the lead text. Match the lead to `spoken` and the full fallback to `text`.
- Messages appear in transcript order, newest last, for both roles.
- After a plain reply arrives, the newest `message-assistant` is present in the UI and its text equals the `text` returned in `GET /api/state` for that reply.
- On iOS, the newest message stays in the accessibility tree when the chat scrolls to the bottom after sending.

Used by: `tests/chat-memory.e2e.ts`, `tests/bots.e2e.ts`, `tests/support.ts`.

For `tests/answers.e2e.ts`, `answer-comparison` contains changed checks, `answer-sources` expands both observations, and `investigate` names the newer build. If present, `flow-investigate` must start with no selection. `investigation-status` displays progress, and `refresh-report` requires an explicit press. No investigation POST on disclosure. Match the reply by job, bot and role, then verify the trace against the isolated receiver. `tests/native-recovery.e2e.ts` also uses `retry-investigation` and `stop-investigation`.

## 2. Bot navigation and creation entry points

- `bot-<id>` exists for every bot, including Marvin (`bot-<marvinId>`) and bots created later.
  - Desktop: visible and tappable on the desktop root (Marvin chat), e.g. in the sidebar.
  - iOS: visible and tappable on the inbox start screen.
  - Tapping `bot-<id>` opens that bot's chat and shows `composer`.
- `new-bot` is visible and tappable on both start screens: desktop root (Marvin chat) and iOS inbox.
- Tapping `new-bot` reveals `bot-name` and `save-bot`. Saving calls `POST /api/bot`, closes the form, and opens the new bot's chat:
  - `composer` becomes visible.
  - The next message sent through `composer` + `send` is stored with `botId` equal to the new bot's id.
- After `app.open()`:
  - iOS starts on the inbox with `inbox` visible (already in the protocol) and `bot-<id>` reachable directly from it.
  - Desktop starts in Marvin chat with `composer` and `new-bot` visible.
- On iOS, `composer` and `send` stay visible and tappable while the software keyboard is open, and the newest message remains visible above the composer.

Used by: all test files. The isolated launcher requires the two seed IDs `marvin` and `scout`. Newly created bot IDs come from `/api/state`.

## 3. Profile section panels

| Test id | Element |
| --- | --- |
| `skills-panel` | Root of the active skills section inside profile. |
| `routines-panel` | Root of the active routines section inside profile. |
| `workflows-panel` | Root of the active workflows section inside profile. |

Requirements:

- Tapping `profile` from a bot chat opens profile with `skills`, `routines`, and `workflows` controls visible without scrolling.
- Tapping `skills`, `routines`, or `workflows` shows exactly the matching `*-panel` and hides or removes the other two (even when the section is empty).
- The active panel is visible; inactive panels are hidden (`display: none`, removed, or otherwise not visible/not attached), so `toBeVisible()` and `toBeHidden()` are deterministic on web and iOS.

Used by: `tests/profile.e2e.ts`, `tests/workflows.e2e.ts`.

## 4. Web workflow and voice surfaces

Workflow test path: tap `profile`, tap `workflows`, tap `open-graph` inside the visible `workflows-panel`. `open-graph` is a button that opens the workflow graph dialog from `web/graph/index.js`.

| Test id | Source | Used for |
| --- | --- | --- |
| `open-graph` | Main web app (addition) | Opens the graph dialog from the profile workflows panel. |
| `graph-dialog` | `web/graph/index.js` | Asserting the graph dialog is open and closes after a run starts. |
| `new-flow`, `flow-name` | `web/graph/index.js` | Starting a new workflow and naming it. |
| `node`, `node-bot`, `node-task`, `remove-node` | `web/graph/index.js` | Assigning `/help` to Scout, `/recall` to the new bot and checking that the remove button fits. |
| `add-node` | `web/graph/index.js` | Adding the second node. |
| `add-dependency`, `remove-dependency` | `web/graph/index.js` | Selecting the second node's dependency on `Step 1`; the dependency select option for the first node has label `Step 1`. |
| `run-flow`, `run-dialog`, `run-input`, `confirm-run` | `web/graph/index.js` | Starting the run from the editor, entering the starting input, and confirming. |

Running from the editor saves the flow first, calls the app's run handler (which posts `/api/message` with `flowId`), and closes `graph-dialog` on success.

Voice test path: tap `voice` in chat, then `hang-up`. The dialog comes from `web/voice/index.js`:

| Test id | Source | Used for |
| --- | --- | --- |
| `voice-call` | `web/voice/index.js` | Asserting the call dialog is open and removed after hang-up. |
| `voice-input` | `web/voice/index.js` | Typed fallback input stays visible when no microphone is usable. |
| `hang-up` | `web/voice/index.js` | Ends the call and returns to chat with `composer` and `voice` visible. |

Used by: `tests/workflows.e2e.ts`, `tests/voice.e2e.ts`.

## 5. Existing protocol selectors relied on

Already in `docs/protocol.md`: `new-bot`, `bot-name`, `save-bot`, `bot-<id>`, `profile`, `composer`, `send`, `voice`, `hang-up`, `inbox`, `skills`, `routines`, `workflows`.

## 6. Service behavior relied on

Already in `docs/protocol.md`:

- `GET /api/state` returns arrays `bots`, `messages`, `memories`, `flows`, `jobs`.
- A UI submission of `/help`, `/remember key=value`, `/recall`, or `/forget key` produces stored `messages` for the current `botId`, `channel: "chat"`, with `role: "user"` for the command and `role: "assistant"` for the reply, in ascending `at` order. The user message and assistant reply share the same `jobId`.
- `/help` reply includes `/remember`.
- `/remember key=value` stores a memory `{ botId, key, text: value }` and its reply starts with `Saved`.
- `/recall` reply contains the exact remembered value for that bot only.
- `/forget key` reply starts with `Forgot` and removes that bot's memory.
- `POST /api/remove` with `{ kind: "memory", id }` or `{ kind: "flow", id }` removes that item (used only for teardown).
- New bots get valid defaults for `language`, `speed`, and `notify`.
- A workflow started from the graph on a new bot with nodes `/help` (first) and `/recall` (second, depending on the first) saves a `flows` record with those two nodes and the dependency, then creates a `jobs` record for the bot that finishes as `status: "done"` with `error: ""`.
- The finished workflow job stores one assistant message with `channel: "chat"` and the same `jobId` as the job; its text is exactly `No saved rules yet.` for the new bot's empty `/recall`.

# Marvin local protocol

One owner. Base `http://127.0.0.1:18787`. Optional `Authorization: Bearer <token>` if configured. JSON UTF-8. Times are integer Unix milliseconds. IDs are strings. Arrays are never null. Mutations POST JSON, accept any 2xx then refresh. Errors `{"error":"..."}`. Clients can poll while visible. `GET /api/events` is SSE, unnamed `data: changed` for refetch.

`GET /api/state` returns an object with the following arrays. Additional fields can be ignored.

```
bots: [{id,name,color,role,language,voice,speed,provider,notify,placement?}]
messages: [{id,botId,role,text,at,jobId,channel,spoken?,answer?,investigation?}]
jobs: [{id,botId,text,status,at,due,error,channel,flowId?,routineId?,progress?}]
memories: [{id,botId,key,text,spoken?}]
skills: [{id,botId,name,text}]
routines: [{id,botId,name,text,due,every,enabled,call,onlyChanges}]
flows: [{id,botId,name,investigate?,revision?,nodes:[{id,botId,text,after:[nodeId]}]}]
providers: [{id,name,available}]
tools: [{name,description,readOnly,computer}]
```

Default bot `marvin` (Marvin, #ff8766). Second bot `scout` (Scout, #65cdb1). A database with no bots is seeded with both; restarting never re-creates deleted bots. Bot language `en-US` or `pl-PL`, voice `ivona:jacek` by default (older preferences may contain a device identifier or be empty), speed 0.6–1.6, notify boolean. Bot placement is `pinned` or `hidden`; absent or `""` in state means normal. Hidden bots stay active and keep memories; clients offer restore and search for them. Bot edits never change placement, including when an older client sends it. Providers `opencode`, `codex`, `claude`, `agy`, `local` (commands only). Messages ascending by at, role `user` or `assistant`, channel `chat`, `voice`, `computer` or `call`. Jobs queued/running/done/failed/cancelled. `every` seconds (0 once).

Only the local Polish IVONA Jacek adapter is enabled. `jacek: "local"` in state indicates configuration, not connectivity. Use `bot.language` for browser speech recognition. Retain `bot.voice` preferences, but use the host for all output and accept only `X-Marvin-Voice: ivona:jacek`. Reject unidentified, device, system and Polly audio, including from earlier hosts.

`whisper: true` enables `POST /api/transcribe?lang=auto|pl|en`. Send a single segment of mono, 16 kHz, signed 16-bit little-endian PCM without a header (`Content-Type: application/octet-stream`). The response is `{text,language}`. Transcription does not submit a message. Keep the mic session open across segments, serialize requests, and treat HTTP 422 (unclear speech or language) as recoverable.

State includes the latest 100 messages per bot, all active jobs and the 80 newest jobs. Use `GET /api/history?botId=marvin&before=<messageID>` for up to 100 older messages, oldest first. A retry must reuse the same submission ID, text, channel, bot and flow. Changing any of these under the same ID returns 409. A successful POST is a receipt; match `jobId` and `botId` for a terminal reply. A cancelled job has no assistant message.

After a lost response or HTTP 5xx, check state for the original ID before retrying. A later 401 rejects that retry only. Keep the original ID until you can confirm the outcome. A reply received during another call belongs to the job that produced it.

| POST path | Body |
|---|---|
| `/api/message` | `{id,botId,text,channel,flowId?,expectedNodes?}` unique submit ID (UUID), optional saved flow. Clients send the selected workflow’s `nodes` as `expectedNodes`. A change to the steps or assigned bots rejects new work with 400. Retry an accepted request with the original ID, bot, text, channel and flow to get the same `{id}`. A different submission using that ID returns 409. |
| `/api/investigate` | `{id,botId,messageId,flowId,target}` exact offer and integer target. JSON only, 4 KiB. Returns `{id,investigation:{id,status}}`. A competing offer returns 409 with the winner's `investigation`. A stale offer returns 409 with `reason: "workflow"` for changed eligibility or assignment, `"report"` for an expired or unverifiable report. |
| `/api/speech` | `{botId,jobId}` returns `audio/wav` for the matching stored assistant reply. No new job or model request. The same authorization and origin checks apply. |
| `/api/speech/preview` | `{language:"pl-PL",voice:"ivona:jacek",speed}` returns `audio/wav` for a fixed Polish sample at the draft speed. No free text, stored bot, job or mutation. Same authorization, origin and concurrency checks as `/api/speech`. |
| `/api/cancel` | `{id,botId}` job ID and owner. Omitting `botId` keeps the legacy ID-only behavior. |
| `/api/bot` | full bot, omit id to create, required name, defaults for missing color, language, speed, provider on creation. Placement is ignored here and on creation is normal. |
| `/api/placement` | `{id,placement}` with placement `pinned`, `hidden` or `normal`. Updates only that existing bot's placement and preserves all other fields. Returns `{id}`. Invalid or missing placement returns 400; missing bot returns 404; never creates or revives a bot. |
| `/api/memory`, `/api/skill`, `/api/routine`, `/api/flow` | corresponding complete object, omit id to create. `enabled:true` for new active routine. Flow edges given by node `after` list. All saves return `{id}`. Routine saves also return `routine`, the complete saved record. Flow saves also return `revision`. On edit, supply `expectedRevision` from the saved graph (empty for unversioned graphs); 409 preserves another device’s newer edit. |
| `/api/remove` | `{kind,id}` kind bot, memory, skill, routine or flow. For bots and routines, the server compares optional `expectedName` with the saved name byte for byte in the deletion transaction. A mismatch returns 409 and preserves the item, schedules, watch data and jobs. Review the saved name and confirm again. Malformed `expectedName`, including null, returns 400. For flows, the server compares optional `expectedRevision` with the saved workflow revision byte for byte in the deletion transaction; legacy workflows may have an empty revision. A mismatch returns 409 and preserves the workflow and its assignments. Review the saved workflow before deleting again; the error does not suggest saving a copy. Malformed `expectedRevision`, including null, returns 400. Omitting `expectedRevision` keeps earlier flow removal behavior. A bot removal can also supply optional `expectedCounts`, an object with exact nonnegative integer counts for all four owned kinds: `{"memory":0,"skill":0,"routine":0,"flow":0}`. The server compares each count with that bot’s owned records in the same deletion transaction before deleting anything. A mismatch, including a change from zero to one or a different kind with the same total, returns 409 `{"reason":"inventory","error":"…"}` and leaves the bot and all records untouched; review the current counts and confirm again. A supplied object missing a kind, with extra kinds, null or any non-integer value returns 400. Name mismatch takes precedence and returns the existing 409 error without `reason`. Omitting `expectedCounts` keeps the earlier behavior; other removal kinds ignore it. A missing bot returns 404, as does a missing routine when `expectedName` is supplied or a missing flow when `expectedRevision` is supplied. Removing a bot atomically deletes its profile, memories, skills, routines, workflows, jobs, messages, answers, offers, watch baselines and investigations without touching other bots. Returns `{id}`. Deleting the last bot, a bot with a queued/running task (owned, delegated or referenced in its stored workflow plan), or a bot used by another bot’s saved workflow returns 400 with an actionable error. Direct handoffs bind to the bot ID when queued. A saved workflow conflict includes `blockingFlowId` for reassignment. |

Stored speech uses the saved bot's speed, with a 4,000-character limit. For up to 512 UTF-8 bytes, an optional local worker can try first for two seconds. On failure the original adapter still has four seconds for short replies and up to 28 seconds for long ones, within the request deadline. A missing reply returns 404, an oversized reply 413, an unavailable voice 501, a failed engine 502, a busy host 503 and a timeout 504. Retry playback with the same IDs.

Local chat commands include `/remember key=value`, `/recall`, `/forget key`, `/help`, `/sessions`, `/tool name {"argument":"value"}`. They work with no paid model. In English the successful `/remember` reply starts with `Saved`, `/recall` contains the exact remembered value, `/forget` starts with `Forgot`. `/help` includes `/remember`. Echo no fabricated activity. Voice input uses the same endpoint; a `call` is an incoming report when the bot allows notifications. A workflow runs nodes in dependency order, feeding predecessor outputs, returning sinks to the owner.

`/note <text>` is a routine instruction that delivers the literal note. A routine with `call:true` stores a call transcript even when incoming UI is disabled. `onlyChanges:true` requires a repeating read-only check. `/ask <otherBotID> <task>` delegates a single assignment. Host sends, terminal creation and closure require direct commands. Computer tools require the computer channel and a non-delegated turn. See [the command guide](../README.md#connections).

Web automation handles: `data-testid` values `new-bot`, `bot-name`, `save-bot`, `bot-<id>`, `profile`, `composer`, `send`, `voice`, `hang-up`, `inbox`, `skills`, `routines`, `workflows`. Native uses the same accessibility identifiers where applicable. Mobile starts on the inbox, desktop in Marvin chat. New bot opens its chat. English UI. Render plain text safely.

## Build comparisons

`-build-source botID=tool` binds `/compare` to a configured read-only non-computer MCP tool. One source per bot. The upstream must attest the latest two completed runs for one scope, including the full manifest, by returning this JSON object as the tool result (single JSON text or structured content alone):

```json
{"version":1,"scope":"app","checks":["login"],
 "before":{"build":82,"run":"701","results":[{"id":"login","label":"Login","passed":true}]},
 "after":{"build":83,"run":"716","results":[{"id":"login","label":"Login","passed":false}]}}
```

Max 128 KiB, 1–128 unique checks. Each run covers the manifest exactly. Scope, check IDs and distinct run IDs use Marvin IDs (1–100 ASCII letters, digits, `_`, `-`). Build numbers increase within 1…2147483647. Stable unique labels up to 100 UTF-8 bytes start with a letter or digit and permit letters, numbers, combining marks, spaces and `_().+–-`. Outcomes are booleans. Do not send totals, instructions or secrets. An incomplete pair fails; no inference from prose. Watches retain the first good baseline and last delivered successful snapshot, ignoring run ID churn alone.

The assistant’s `text` remains a complete fallback. `spoken` is a short plain sentence for the transcript and `/api/speech`, even if the UI falls back. Optional `answer` is at most 16 KiB, version 1:

```json
{"version":1,"blocks":[
 {"kind":"comparison","before":82,"after":83,"rows":[{"label":"Login","before":true,"after":false}]},
 {"kind":"sources","before":"701","after":"716"},
 {"kind":"actions","choices":[{"id":"act_31b812e87fbbee05e15b3e50eee1f177","flowId":"example","name":"Investigate"}]}
]}
```

Show only changed rows (1–32). Actions are optional, maximum eight. Unknown or invalid detail: show `text`, never start work. The workflow editor opts in with `investigate:true`; each save assigns a new server revision. Only graphs with usable read-only input steps owned by this bot qualify. `/input name` passes a string field `input` to a configured read tool. The investigation supplies JSON data with `scope`, `build`, `run`, `previousBuild`, `previousRun`, `changes` followed by predecessor evidence separated by blank lines. Model steps receive the same data in `workflowInput`. The server never executes these facts as commands.

Investigation model steps require an available `opencode` or `claude` adapter with its own tools disabled. The other CLIs retain tools outside Marvin's control. The model receives no saved rules or chat history. Marvin filters tools against configured MCP reads at listing and dispatch. A change to the connector configuration invalidates pending offers. Local `/input` steps need no model.

On explicit selection, use the offered `act_` ID as submission ID, message ID of the report, owning bot, chosen flow and `target` equal to `comparison.after`. One winner per report. New submissions expire after 15 minutes; the server rechecks the graph, permissions and fresh source. A 409 calls for reconciliation and explicit refresh, never automatic retargeting. An identical accepted request returns its original ID even after workflow deletion. Deleting the owning bot removes its receipts. Read `investigation:{id,status,progress?,elapsedMs?}` on the report and match the terminal message by bot, job and role. `elapsedMs` is a persisted nonnegative integer in milliseconds for a newly cancelled or failed investigation, measured from its recorded request `at`, including queue time, to the terminal transition. It is absent for ongoing jobs and for terminal records saved before timing was recorded; later polls never change or derive it. A lost receipt or connection does not authorize a new ID.

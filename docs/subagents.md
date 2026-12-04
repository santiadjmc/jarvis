# Subagents

A subagent is an independent model + tool loop that the main assistant (or another subagent) hands a
self-contained task to. Runs are persisted, cancellable, time-limited, and reported to the client over the
WebSocket. Code: `src/backend/agent/Subagent/`.

## Audit of the previous implementation (what this PR changed)

| Area | Before | Now |
| --- | --- | --- |
| Agent definitions | `{id, name, description, model}` only, hand-validated, silently filtered | zod schema (`agentSchema.ts`) with persona, fallback model, tool allow/deny, step/time/temperature limits, `canSpawn`; invalid entries are skipped with a log line that lists the problems |
| User agents | one `<data dir>/agents.json` that *replaced* the bundled file | still works (legacy), plus `<data dir>/agents/*.json` and an admin API |
| Lifecycle | fire-and-forget; only an in-memory `Set` of active ids; no status, no result store, cancel impossible, failures only logged | `queued → running → succeeded / failed / cancelled / timeout` in the `subagent_runs` table (DB migration 2) |
| Concurrency | over `JARVIS_MAX_SUBAGENTS` the call was **rejected** | extra runs **queue** (up to `JARVIS_SUBAGENT_QUEUE_MAX`), then are rejected |
| Result | always broadcast to every client as a `proactive` stream; the parent model got only `spawned: true` | `sync` mode returns the structured report to the parent; `background` mode returns a run id and still delivers the report as before |
| Timeouts | none (a hung provider call held a slot forever) | per-run wall clock (agent `timeoutMs` → `delegate_task.timeout_seconds` → `JARVIS_SUBAGENT_TIMEOUT_MS`, 10 min) |
| Models | `model` string resolved with the alias map only; any provider error = failed task | per-agent model / `role:<role>` / alias, plus `fallbackModel` tried on a provider error before any output |
| Tools | every approval-free tool; a subagent could call `delegate_task` itself without limit | approval-free tools ∩ agent allow − deny; delegation tools hidden unless `canSpawn` (depth capped) |
| Security | tainted-origin cap + restricted tool set, egress guard | all of that is unchanged and still applies; additionally a subagent's taint now flows back into the caller (below) |

## Defining agents

Pick one file per agent in `<data dir>/agents/<id>.json` (`~/.local/share/jarvis/agents/` by default). Files are
validated on load; a file with an invalid definition is skipped (and listed by `agentAdmin.listInvalidFiles()`).
Chosen over a `jarvis.config.json` section so agent files can be created, edited and removed atomically and
independently, and so the shared config schema stays untouched. A same-id user file overrides a bundled agent;
deleting it restores the bundled one. The old `<data dir>/agents.json` keeps working and, as before, replaces the
bundled list when present.

```json
{
  "id": "analyst",
  "name": "Analyst",
  "description": "Digs through files and numbers and reports a concise summary.",
  "model": "claude/claude-sonnet-5-5",
  "fallbackModel": "role:fast",
  "systemPrompt": "Be terse. Show the calculation behind every number.",
  "tools": { "allow": ["read_file", "list_dir", "grep_files", "calculate"], "deny": ["grep_files"] },
  "maxSteps": 12,
  "timeoutMs": 300000,
  "temperature": 0.2,
  "canSpawn": false
}
```

| field | meaning |
| --- | --- |
| `id`, `name`, `description` | required; `id` is `[a-z0-9_-]{1,48}`. The description is shown to the calling model, write it as "good at X". |
| `model` | `<provider>/<model>` ref, bare name (default provider), configured alias, or `role:fast` / `role:deep` / `role:subagent` (see [providers.md](providers.md)). Omitted: `role` or else the `subagent` role. |
| `role` | shorthand for `model: "role:<role>"`; `model` wins if both are set. |
| `fallbackModel` | same forms; used when the primary fails with a provider error before producing output. |
| `systemPrompt` | persona / extra instructions appended to the base subagent prompt. |
| `tools.allow` / `tools.deny` | narrow the tool set (deny wins). They can only narrow: tools that need user approval, device tools and, for tainted runs, anything outside `JARVIS_TAINTED_RUN_TOOLS` are never available. Enforced both in the advertised tool list and when a call is executed. |
| `maxSteps` | LLM↔tool round trips (default `JARVIS_MAX_TOOL_TURNS`, else unlimited). If hit without a report the run still succeeds with a "stopped after N steps" note. |
| `timeoutMs` | wall-clock budget, 1 s – 1 h. |
| `temperature` | 0 – 2, passed to the provider. |
| `canSpawn` | may use `delegate_task` & co. (default `false`). Nesting is capped by `JARVIS_SUBAGENT_MAX_DEPTH` (default 2); a nested run is rejected if its parent is not `canSpawn`, is finished, or the cap is hit. |

### Admin API (for the CLI)

`src/backend/agent/Subagent/agentAdmin.ts`: `listAgents`, `getAgent`, `validateAgent` (returns `{ok, errors, warnings}`,
warns about unknown fields/tools), `createAgent`, `updateAgent(id, patch)` (merge; `null` clears a field),
`deleteAgent`, `listInvalidFiles`. Errors are `AgentAdminError` with `code` `invalid | exists | not_found | builtin`.
Writes are atomic (temp + rename, mode 0600). Runtime control for the CLI: `subagentManager` in `subagentRunner.ts`
(`submit`, `get`, `list`, `wait`, `cancel`, `onEvent`).

## Runtime

`subagentManager` (`subagentRunner.ts`) owns scheduling; `AIOrchestrator.executeSubagent` (`ai/index.ts`) is the
model/tool loop it calls.

* States: `queued → running → succeeded | failed | cancelled | timeout`; terminal rows are immutable (a late result
  can't overwrite a cancel). Runs interrupted by a restart are marked `failed: interrupted by restart`.
* Persisted in `subagent_runs`: agent, input (`task`), output (`result`), `model` actually used (after fallback),
  prompt/completion tokens, `steps`, `mode`, `depth`, `parent_run_id`, `origin`, `tainted` + `taint_sources`,
  `created/started/finished_at` (duration = finished − started), `error`.
* Parallel delegation: `JARVIS_MAX_SUBAGENTS` run at once; the rest queue. A sync-waiting parent releases its slot
  while it waits so its children can't deadlock behind it.
* Cancellation aborts the run's `AbortSignal` (passed to the provider call, checked between tool calls) and cascades to
  child runs. Timeouts do the same with status `timeout`.
* **Approvals:** subagents only ever run tools that need no approval. Approval-gated tools are not advertised, and if
  a model calls one anyway it gets an error; nothing is routed to the `ApprovalBroker`, so a subagent can't prompt or
  bypass it.
* **Provenance:** a run delegated from a tainted conversation starts tainted, runs with the restricted offline tool
  set and counts against `JARVIS_TAINTED_SUBAGENT_MAX` (unchanged). New: whatever a subagent reads taints its own
  conversation, the report carries `tainted: true` + `taintSources`, and `utils/provenance.ts` treats a
  `delegate_task` / `get_subagent_result` / `get_subagent_status` result with `tainted: true` as tainting the caller.
  The calling conversation therefore gets the same guards (restricted delegates/tasks, redaction, egress checks) after
  it consumes tainted output. The egress guard runs on every subagent tool call as before.

## Tools (model-facing)

| tool | purpose |
| --- | --- |
| `delegate_task {instructions, agent?, mode?, timeout_seconds?}` | `mode: "background"` (default) → `{runId, taskId, status}` immediately, report delivered to the user when done; `"sync"` → waits and returns `{runId, status, output, model, usage, steps, durationMs, tainted, taintSources}`. The description lists the live agent presets. |
| `list_agents` | id, description, model, fallback, limits, tool restrictions, `canSpawn`, source. |
| `get_subagent_result {run_id, wait_seconds?}` | status, plus `output` once finished (capped at 20k chars; full text in the DB). `wait_seconds` (≤ 300) blocks instead of polling. |
| `get_subagent_status {run_id? | status?, limit?}` | one run, or recent runs plus active/queued counts. |
| `cancel_subagent {run_id}` | cancels a queued/running run and its children. |

Run ownership is not enforced per client: every authenticated client of this single-user server can see and cancel
every run (the same trust model as the rest of the tool surface).

## WebSocket protocol (for the app)

All additions are optional and additive; clients that don't know them ignore them (unknown server types are dropped).
The protocol version of the subagent event stream is `v: 1`; the app should ignore events with a higher `v` it doesn't
understand and must tolerate unknown fields.

### Server → client: `subagent_event` (broadcast to every connected client)

```jsonc
{
  "type": "subagent_event", "id": "<uuid>", "v": 1,
  "event": "queued | started | progress | tool_call | tool_result | completed | failed | cancelled | timeout",
  "runId": "<uuid>", "parentRunId": "<uuid>?", "agent": "researcher | default | …",
  "mode": "sync | background", "depth": 0,
  "status": "queued | running | succeeded | failed | cancelled | timeout",
  "model": "provider/model?",
  "delta": "text chunk (progress)?", "step": 3,
  "tool": "web_search (tool_call, tool_result)?", "success": true,
  "result": "final report (completed)?", "error": "(failed, cancelled, timeout)?",
  "usage": { "promptTokens": 0, "completionTokens": 0 }, "durationMs": 1234, "tainted": false,
  "timestamp": 1760000000000
}
```

Order per run: `queued`, `started`, any number of `progress` / `tool_call` / `tool_result`, then exactly one terminal
event (`completed`, `failed`, `cancelled` or `timeout`). `progress.delta` carries the streamed assistant text for
every run (including sync runs). `usage`, `durationMs`, `result` and `tainted` appear on terminal events.

### Legacy messages (unchanged for old clients)

Background runs still stream `token` messages (`proactive: true, subagent: true`) and end with a `stream_end`
carrying the report, as before. They now also carry `subagentRunId`. New clients should render from `subagent_event` and
ignore `token` / `stream_end` messages that have a `subagentRunId` to avoid showing the report twice. Sync runs do not
emit the legacy messages (their report goes back to the calling model).

### Client → server

* `{ "type": "subagent_cancel", "id": "<uuid>", "runId": "<run id>" }`: cancel a run (needs the `tools:execute`
  permission). The result arrives as the `cancelled` event.
* `{ "type": "subagent_list", "id": "<uuid>", "status"?: "running", "limit"?: 50 }` → server replies
  `{ "type": "subagent_list_response", "id", "requestId": "<the request id>", "runs": [{ runId, parentRunId?, agent, status, mode, model?, task, result?, error?, createdAt, startedAt?, finishedAt?, usage }] }` (also `tools:execute`).

## Trying it

```bash
mkdir -p ~/.local/share/jarvis/agents
cat > ~/.local/share/jarvis/agents/analyst.json <<'JSON'
{ "id": "analyst", "name": "Analyst", "description": "Summarises files concisely", "role": "fast", "maxSteps": 8, "tools": { "allow": ["read_file", "list_dir", "grep_files"] } }
JSON
npm start    # then ask Jarvis: "have the analyst summarise ./docs, wait for the result"
sqlite3 ~/.local/share/jarvis/jarvis.db "select id,agent,status,model,prompt_tokens,completion_tokens from subagent_runs order by created_at desc limit 5"
```

## Known gaps

* A sync `delegate_task` isn't cancelled when the *parent chat* is cancelled (tool calls carry no abort signal); the run
  is bounded by its timeout and can be cancelled with `cancel_subagent` / `subagent_cancel`.
* Run ownership isn't scoped per client (see above).
* Token usage is only recorded when the provider reports it (some OpenAI-compatible servers don't).

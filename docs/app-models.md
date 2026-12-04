# App: models & subagents protocol

Optional, additive WebSocket messages used by the Flutter app's **Settings → Models** section, the per-conversation
model selector and the subagent UI. Clients that don't know them ignore them; the app only sends them when the
server advertises the matching entry in `connected.features` (`"models"`, `"subagents"`), so an older server is never
sent frames it would reject (`VALIDATION_ERROR`).

Code: `src/backend/server/ws/modelsApi.ts` (handlers), `Protocol.ts` (zod schemas), `types/ws.ts` (types).

## Security rules

* **No secret ever leaves the server in these responses.** Providers are described by id, type, enabled flag,
  `keyConfigured` (a boolean), the endpoint *origin* only (no path/credentials/query) and health. Error strings from
  providers are passed through `ModelsApi.redact` (key values, `sk-…`/`jvs_…` tokens, `Bearer …`, URL credentials,
  `?api_key=`).
* **No message accepts an API key.** Adding/removing providers and setting keys stay CLI-only
  (`jarvis providers …`, [cli.md](cli.md)); extra fields on any models message are stripped by the schema.

## Permissions

| message | needs |
| --- | --- |
| `models_providers`, `models_list`, `models_roles`, `model_select` | `chat:send` (the same permission that lets a client pick `model` on a chat) |
| `models_set_role` | `config:write` **and** `models:switch` (both held by `admin` keys / the master key; `admin:*` implies all) |

`models_roles_response.canEdit` tells the client whether the edit UI should be enabled. A denied read is an `error`
frame (`PERMISSION_DENIED`, `requestId` = the request id); a denied `models_set_role` is a
`models_set_role_response` with `ok: false, code: "PERMISSION_DENIED"`.

## Client → server

```jsonc
{ "type": "models_providers", "id": "<uuid>", "refresh"?: true }          // refresh = live connection test (else ≤30 s cache)
{ "type": "models_list", "id": "<uuid>", "provider"?: "claude", "refresh"?: true } // refresh = ask providers for their model list (≤8 s each)
{ "type": "models_roles", "id": "<uuid>" }
{ "type": "model_select", "id": "<uuid>", "sessionId"?: "…", "model"?: "claude/claude-sonnet-5-5" } // empty/absent = default routing
{ "type": "models_set_role", "id": "<uuid>", "role": "fast|deep|embedding|subagent", "model": "<ref>" | null }
```

## Server → client (each has `requestId` = the request's `id`)

* `models_providers_response { providers: [{ id, type, enabled, isDefault, keyConfigured, endpoint?, health: { state: ok|down|disabled|unknown, latencyMs?, modelCount?, error?, checkedAt? } }] }`
* `models_list_response { models: [{ ref, provider, model, displayName, alias?, contextWindow?, capabilities?, kind: chat|embedding|other, source: configured|discovered }], refreshed, errors?: [{provider, error}] }`
  — configured models (with metadata from `jarvis.config.json`) plus the last discovery results.
* `models_roles_response { roles: { fast, deep, embedding?, subagent? }, canEdit }`
* `model_select_response { ok, sessionId?, model?, error? }` — validates the choice against configured/discovered
  models (aliases resolve; disabled/unknown providers are refused). The server keeps **no** per-conversation state:
  the app stores the choice and sends it as `model` on each `chat` message (already supported).
* `models_set_role_response { ok, roles?, restartRequired, error?, code? }`

### Applying role changes (no restart needed)

`models_set_role` writes the config atomically through `config/admin.ts#setRoleAssignment` (validated by the zod
schema), then reloads in-process: `llmClient.reload()` rebuilds the provider registry and
`modelManager.loadFromConfig()` refreshes roles/metadata, so the next turn uses the new model. Chats already in
flight keep the adapter they started with. If the reload throws, the response is `ok: true, restartRequired: true`
and the app tells the user to restart the server. Provider changes made with the CLI still need a restart (or any
future reload hook).

## Subagents

The app consumes the existing `subagent_event` / `subagent_list` / `subagent_cancel` protocol ([subagents.md](subagents.md)).
It renders from `subagent_event` and ignores legacy `token`/`stream_end` frames that carry `subagentRunId`.

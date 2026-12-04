# Providers and models

Jarvis can talk to any number of model providers at once and route each role (fast chat, deep reasoning,
embeddings, subagents) to a different `<provider>/<model>`.

## Provider types

| type | endpoint | auth | notes |
| --- | --- | --- | --- |
| `anthropic` | `https://api.anthropic.com/v1/messages` (native Messages API, SSE streaming, tool use) | API key (`x-api-key`) | Models discovered via `GET /v1/models`. No embeddings API, so it can't be assigned the `embedding` role. |
| `openai` | `https://api.openai.com/v1` | API key | Discovery filters `/v1/models` to chat-capable and embedding models. |
| `openai-compatible` | any `baseUrl` (Ollama, LM Studio, vLLM, llama.cpp, NIM, OpenRouter, relays...) | optional API key | Discovery via `/v1/models` (or Ollama's `/api/tags`). Ollama is auto-detected per provider (`flavor: auto`), so `keep_alive` and warm-up only happen for real Ollama servers. |

> **Anthropic auth.** An API key (`authMode: "api-key"`, `x-api-key`) is the default and recommended mode.
> `authMode: "setup-token"` (a `claude setup-token` token, `sk-ant-oat...`, sent as `Authorization: Bearer` with
> `anthropic-beta: oauth-2025-04-20`) is **experimental and opt-in**; Jarvis logs a one-time warning when it is used.
> Anthropic's terms ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)) currently say subscription
> OAuth is intended for Claude Code and native Anthropic apps, so use it only if you have permission from Anthropic.
> Jarvis always sends honest `User-Agent: Jarvis` headers and never impersonates Claude Code (no fake client headers or
> system-prompt prefix); if Anthropic rejects the token, you get "Anthropic rejected the setup token for third-party use;
> use an API key" rather than a workaround. The token is a secret like an API key: `.env` only, redacted from errors.

## Config file

Non-secret, validated with zod. Location: `$JARVIS_CONFIG_PATH`, default `$JARVIS_DATA_DIR/jarvis.config.json`
(`~/.local/share/jarvis/jarvis.config.json`).

```json
{
  "version": 1,
  "providers": [
    { "id": "local",  "type": "openai-compatible", "baseUrl": "http://127.0.0.1:11434/v1", "authMode": "none", "flavor": "auto" },
    { "id": "claude", "type": "anthropic", "authMode": "api-key", "apiKeyEnv": "JARVIS_PROVIDER_CLAUDE_API_KEY" },
    { "id": "openai", "type": "openai",    "authMode": "api-key", "apiKeyEnv": "JARVIS_PROVIDER_OPENAI_API_KEY", "enabled": false }
  ],
  "models": [
    { "ref": "claude/claude-sonnet-5-5", "alias": "sonnet", "contextWindow": 200000, "capabilities": ["chat", "tools"] }
  ],
  "roles": {
    "fast": "local/llama3.2",
    "deep": "claude/claude-sonnet-5-5",
    "embedding": "local/nomic-embed-text",
    "subagent": "local/llama3.2"
  },
  "defaultProvider": "local"
}
```

* **Secrets live only in `.env`**, referenced by variable *name* (`apiKeyEnv`). Convention: `JARVIS_PROVIDER_<ID>_API_KEY`.
* **Model refs** are `<providerId>/<modelId>` (the model id may itself contain `/`). A bare name (`llama3.2`) resolves to
  `defaultProvider` (default: the provider of the `fast` role). This applies to the `fast`/`deep` roles, the subagent
  `agents.json` `model` field, `delegate_task` and client model switches. Aliases from `models[].alias` are accepted too.
* `roles.subagent` is the model subagents use when `agents.json` doesn't name one.
* Validation errors list every problem with its path (e.g. `providers.0.baseUrl: baseUrl is required for openai-compatible providers`).
* A malformed config file stops startup with that message instead of silently falling back.

## Migrating from `AI_*` env vars

Nothing to do. If the config file doesn't exist, Jarvis synthesizes the equivalent in memory:

| env | becomes |
| --- | --- |
| `AI_BASE_URL` (or `OLLAMA_BASE_URL` + `/v1`), `AI_PROVIDER`, `AI_TIMEOUT`, `OLLAMA_BASE_URL` | provider `default` (`openai-compatible`, `baseUrl`, `flavor`, `timeoutMs`, `nativeBaseUrl`) |
| `AI_API_KEY` | `apiKeyEnv: "AI_API_KEY"` (unchanged; no key means no `Authorization` header) |
| `AI_MODEL` / `AI_DEEP_MODEL` / `OLLAMA_EMBEDDING_MODEL` | roles `fast` / `deep` / `embedding` = `default/<model>` |

Model ids for the default provider stay bare in the app (`llama3.2`), so existing clients see no change. To move to the
file, add providers through the programmatic API (`src/backend/config/admin.ts`) or write the JSON by hand; once the
file exists it takes over and the `AI_MODEL`-style variables are ignored. Embeddings keep working as before
(Ollama native `/api/embed`, or `/v1/embeddings` elsewhere).

## Programmatic API (for the CLI)

`src/backend/config/admin.ts`: `getConfig`, `addProviderWithKey`, `updateProviderConfig`, `removeProviderAndKey`,
`setProviderApiKey`, `setRoleAssignment`, `saveModel`, `deleteModel`, `discoverModels`, `testProvider`. Each call
validates and saves atomically (temp file + rename). `src/backend/config/jarvisConfig.ts` has the pure `load/save/add/remove/
update/setRole` helpers and `src/backend/config/envFile.ts` upserts/removes `.env` keys while preserving comments and order
(file mode `0600`). Override the `.env` path with `JARVIS_ENV_PATH`.

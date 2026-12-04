# Jarvis CLI

One command configures everything, so you never hand-edit `.env` or `jarvis.config.json`:

```bash
npm run jarvis                 # interactive menu (in a terminal)
npm run jarvis -- setup        # first-run wizard
npm run jarvis -- <command> …  # scripted use; add --json for machine-readable output
```

`npm link` (or `npm i -g .`) also installs a `jarvis` command (`bin/jarvis.js`, runs the TypeScript sources through `tsx`).

Prompts use [`@clack/prompts`](https://github.com/bombshell-dev/clack): small, actively maintained, ESM, with masked password input and a clean cancel model. It is the CLI's only new dependency; argument parsing uses Node's built-in `util.parseArgs`.

## Where things are written

| What | Where | Written by |
| --- | --- | --- |
| Secrets (master key, provider keys, SMTP password…) | `.env` | `config/envFile.ts` (comments and order preserved) |
| Providers, models, roles | `jarvis.config.json` (`<data dir>` by default) | `config/admin.ts` |
| Everything else (ports, features, paths) | `.env` | `config/envFile.ts` |

- **Atomic writes**: temp file + rename; `.env` stays mode `600`.
- **Backups**: before the first write of each command, `.env` and `jarvis.config.json` are copied to `<data dir>/backups/<name>.<timestamp>.bak` (newest 25 kept per file). `--no-backup` skips this.
- **Restart**: the server reads configuration at startup and has no reload hook, and the CLI adds no network admin API. Every change prints (and `--json` reports `"restartNeeded": true`) that you must restart the server.
- `.env` location: the repo's `.env`, or `$JARVIS_ENV_PATH`, or `--env <path>`. Config location: `$JARVIS_CONFIG_PATH`, or `--config <path>`.

## Secrets on the command line

Secrets are never accepted as normal output and are masked everywhere (`jvs_••••9n (52 chars)`). To pass one non-interactively use:

- `--api-key-stdin` (reads stdin), or `--api-key-from-env NAME`;
- `--api-key VALUE` works but warns, since it lands in shell history.

The only time a full secret is printed is once, when `setup` / `config set JARVIS_MASTER_KEY --generate` creates a new master key (you need it for the app).

## Commands

### `jarvis setup`
Interactive wizard: data dir → server (host, port, TRUST_PROXY, CORS origins; TLS is done by a reverse proxy) → master key (generated with 36 random bytes, `jvs_` prefix) → provider(s) with a live test → model discovery → roles (fast / deep / embedding / subagent) → optional features (SearXNG, Google OAuth, SMTP, Piper TTS, process manager, tools & safety, Redis, context tuning) → doctor summary. If no `.env` exists it is created from `.env.example`.

Non-interactive: `jarvis setup --yes [--data-dir D] [--host H] [--port P] [--origins URLS] [--generate] [--type … provider flags] [--fast REF --deep REF --embedding REF --subagent REF] [--offline] [--no-models]`. A master key is generated when none usable exists (`--generate` forces a new one) and, with `--json`, returned once in `masterKey`.

### `jarvis providers`
`list`, `add`, `edit <id>`, `remove <id> [--yes]`, `test [id]`.

```bash
jarvis providers add --type anthropic --id claude --api-key-stdin <<< "$ANTHROPIC_API_KEY"
jarvis providers add --type openai --id openai --api-key-from-env OPENAI_API_KEY
jarvis providers add --type openai-compatible --id ollama --base-url http://127.0.0.1:11434/v1 --no-key
jarvis providers edit claude --api-key-stdin          # rotate a key
jarvis providers test                                  # live test of every enabled provider
```

- `anthropic`: API key by default. `--auth-mode setup-token` is **experimental** and requires `--experimental` (or an explicit confirmation in the interactive flow); see the terms note in [providers.md](providers.md).
- `openai`: API key only.
- `openai-compatible`: base URL plus an optional key; the interactive flow auto-detects a local Ollama.
- Keys are stored in `.env` as `JARVIS_PROVIDER_<ID>_API_KEY`; the config file only holds that variable's name.

### `jarvis models`
`list`, `discover [--provider id] [--yes|--all|--model a,b]`, `add <provider/model> [--alias --context --capabilities]`, `alias <ref> <alias>`, `remove <ref>`, `roles [--fast REF] [--deep REF] [--embedding REF] [--subagent REF]` (`none` clears an optional role). Without `--yes`, `discover` only lists what it finds.

### `jarvis config`
`list [group]`, `get KEY`, `set KEY VALUE`, `unset KEY`, `edit` (interactive), `path`. Works for every key in `.env.example` (catalog in `src/cli/envCatalog.ts`, enforced by a test), validated by type/range/enum, and shows the source of each value: `.env`, `environment`, `default` or `unset`. Unknown keys are refused unless `--force`. `config set JARVIS_MASTER_KEY --generate` makes a fresh key.

### `jarvis data`
`stats`, `memories list|search|show|pin|unpin|delete`, `conversations list|search|show|delete`, `export [--out file]`, `clear <memories|history|tasks|calendar|all>`.

`clear` always writes a JSON export to `<data dir>/backups/` first (`--no-backup` does **not** apply here). Interactively you must type the scope word to confirm; non-interactively pass `--yes`. Deleting one memory/conversation asks (or needs `--yes`). Exports exclude embeddings.

### `jarvis doctor`
Checks Node, `.env` (permissions, unknown keys, invalid values), the master key, incomplete feature groups (Google, SMTP, Piper), data dir, the database and schema, `jarvis.config.json`, each provider (live test, `--offline` to skip), role references, and SearXNG. Every problem comes with a fix. Exit code 1 when anything failed.

### `jarvis agents` (alias `subagents`)
Manages the subagents described in [subagents.md](subagents.md) (built on `agent/Subagent/agentAdmin.ts`). In a terminal, `jarvis agents` opens a menu; main menu → "Subagents".

| Command | What it does |
| --- | --- |
| `list [--type bundled\|legacy\|user]` | All agents with their source (bundled / legacy / user, "override" when a user file replaces a bundled id) plus any **invalid files** in `<data dir>/agents/` and why. |
| `show <id>` | Full definition including the system prompt and file path. |
| `create [id]` | Interactive wizard (id, name, description, model picker, fallback, system prompt via `$EDITOR` or typed lines, tool allow/deny from the real tool registry, max steps, timeout, temperature, `canSpawn`). Non-interactive: `create <id> --name N --description D [--model REF\|--role fast\|deep\|subagent] [--fallback REF] [--prompt T\|--prompt-file F\|--prompt-stdin] [--allow a,b] [--deny a,b] [--max-steps N] [--timeout-ms N] [--temperature X] [--can-spawn]`. Creating a bundled id makes an override. |
| `edit <id>` | Wizard pre-filled with the current values, or flags (same as `create`; `--no-spawn`; `--clear model,role,fallback,prompt,tools,maxSteps,timeoutMs,temperature`; `--allow ""` clears the allow list). Editing a bundled agent saves a user override. |
| `duplicate <id> <new-id> [--name N]` | Copies any agent into a new user agent. |
| `delete <id> [--yes]` | Deletes a user agent file after confirmation. **Deleting an override restores the bundled agent**, and says so. Bundled/legacy agents can't be deleted. |
| `validate [id] [--file F]` | Validates one agent, a JSON file, or (default) everything including invalid files. Warns on unknown tool names. Exit 1 when anything is invalid. |
| `runs [list] [--status S] [--agent ID] [--limit N]` | Recent runs from the `subagent_runs` table (statuses: queued, running, succeeded, failed, cancelled, timeout). |
| `runs show <id or prefix>` | Task, result/error, model, steps, tokens, taint info. |
| `settings [--max-concurrent N] [--queue-max N] [--timeout-ms N] [--max-depth N]` | Reads/writes `JARVIS_MAX_SUBAGENTS`, `JARVIS_SUBAGENT_QUEUE_MAX`, `JARVIS_SUBAGENT_TIMEOUT_MS`, `JARVIS_SUBAGENT_MAX_DEPTH` in `.env` (validated, backed up). `settings unset <name>` returns to the default. Interactive without flags. |

Agent files are written one per file to `<data dir>/agents/<id>.json` (atomic). Before a user agent file is overwritten or deleted it is copied to `<data dir>/backups/agents/`. Agent changes and settings are read at server start, so every write prints (and `--json` reports `"restartNeeded": true`) the restart notice. All commands accept `--json`.

```bash
jarvis agents create scout --name Scout --description "Quick lookups" --role fast --allow web_search,web_fetch --max-steps 8 --prompt "Answer in three bullets."
jarvis agents runs --status failed --limit 5
jarvis agents settings --max-concurrent 5
```

## Exit codes
`0` success, `1` runtime failure / failed checks, `2` usage error, `130` cancelled.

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

### Subagents
Listed in the menu as "Subagents (coming soon)".

## Exit codes
`0` success, `1` runtime failure / failed checks, `2` usage error, `130` cancelled.

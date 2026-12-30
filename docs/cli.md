# The `jarvis` CLI

`npm run jarvis` (or `jarvis` once linked) manages the server's configuration and data without hand-editing files. With no command in a terminal it opens an interactive menu; every command also works non-interactively and takes `--json`. Other global options: `--yes`/`-y`, `--env <path>`, `--config <path>`, `--no-backup` and `--offline`.

| Command | What it does |
| --- | --- |
| `setup` | First-run wizard: data directory, server settings, master key, provider, models, roles and optional features. |
| `providers [list\|add\|edit\|remove\|test]` | Manage model providers (`anthropic`, `openai`, `openai-compatible`, `claude-cli`). Secrets come from a masked prompt, `--api-key-stdin` or `--api-key-from-env NAME`; `claude-cli` takes none. `test` runs a real round trip and prints the CLI version and login state for `claude-cli`. |
| `models [list\|discover\|add\|alias\|remove\|roles]` | Register models and assign the `fast`, `deep`, `embedding`, `subagent` and `voiceFast` roles. |
| `config [list\|get\|set\|unset\|edit\|path]` | Read and change any `.env` setting, validated, secrets masked, with an automatic backup. |
| `data [stats\|memories\|conversations\|reembed\|export\|clear]` | Inspect, search, export and clear what Jarvis stored. `clear` always writes a backup first. |
| `doctor` | Validate config, env, database, providers and embeddings (`--offline` skips network checks). |
| `status` | Is the server answering `/health`, and what does the process manager say? |
| `voice [status\|models list\|models download <name>]` | Show which speech engines are usable and download local models. |
| `agents [list\|show\|create\|edit\|duplicate\|delete\|validate\|runs\|settings]` | Manage subagent presets (`subagents` is an alias). |
| `mcp [list\|add\|edit\|remove\|test]` | Register local MCP servers (a stdio command or a `127.0.0.1` URL) whose tools Jarvis re-exposes. `test` starts the server and lists its tools. |
| `autonomy [status\|ask\|on\|full\|off]` | Show or change how freely Jarvis acts. `full` needs `--yes`. `off` means `ask`. |
| `watch [list\|add\|edit\|remove\|enable\|disable\|test\|events]` | Manage background watchers that raise alerts (see below). A running server picks changes up within a few seconds. |
| `audit [--limit N] [--tool NAME] [--auto]` | Recent tool calls from the audit log: what ran, with which arguments, whether it was approved or auto-executed, and the outcome. |
| `audit verify [--device ID] [--file PATH]` | Check the hash chain of device audit entries, on the server or in a device's local log file. Exits 1 when a chain is broken. |
| `control [status\|on\|off\|start\|stop]` | Device control sessions and the kill switch. `off` stops every device at once; `start <device>` takes `--scopes`, `--risk` and `--minutes`. |

The CLI edits files on disk, so a running server picks up most changes only after a restart (changing a model role from the app reloads providers without one). The prompt library is only loaded for interactive use, so scripted calls need nothing extra.

```bash
npm run jarvis -- providers add --type anthropic --id claude --api-key-stdin <<< "$KEY"
npm run jarvis -- providers add --type claude-cli --id claude-cli --binary /usr/local/bin/claude --fallback-model local/llama3.2
npm run jarvis -- models roles --fast claude/claude-sonnet-5-5 --embedding local/nomic-embed-text
npm run jarvis -- data reembed --dry-run
npm run jarvis -- status --json
```

`providers add|edit` with `--type claude-cli` also accepts `--binary PATH`, `--default-model M`, `--extra-args "<flags>"`, `--pass-env A,B`, `--idle-timeout MS`, `--max-concurrent N`, `--timeout MS` and `--fallback-model <provider>/<model>`. See [configuration](configuration.md#claude-subscription-claude-cli-provider).

```bash
npm run jarvis -- mcp add files --command npx --args "-y @modelcontextprotocol/server-filesystem /home/me/notes"
npm run jarvis -- mcp add notes --url http://127.0.0.1:8123/mcp --auto-approve
npm run jarvis -- mcp test files
```

`mcp add|edit` take `--command`, `--args "<A B>"`, `--cwd`, `--set-env K=V,K2=V2`, `--pass-env A,B`, `--url`, `--auto-approve`, `--timeout MS` and `--enabled|--disabled`. See [local MCP servers](configuration.md#local-mcp-servers).

### Watchers

```bash
npm run jarvis -- watch list
npm run jarvis -- watch add port --name NAS --host 10.0.0.9 --port 445 --urgency interrupt
npm run jarvis -- watch add http --url https://example.com/health --critical
npm run jarvis -- watch add metric --metric disk --path / --warn 80 --crit 92
npm run jarvis -- watch edit builtin-gmail-vip --senders boss@corp.com,@bank.example
npm run jarvis -- watch enable builtin-gmail-vip
npm run jarvis -- watch test NAS
```

Kinds: `http`, `port`, `ping`, `metric`, `gmail`, `calendar`, `github`. Common options: `--name`, `--interval SECONDS`, `--urgency log|digest|notify|interrupt`, `--max-urgency`, `--cooldown MINUTES`, `--expires ISO`, `--one-shot`, `--spec JSON` (merged into the kind's settings) and `--rules JSON` (match predicates and per-event urgency). `--critical` makes an interrupt that may break quiet hours; only the CLI can set it. `--action 'tool:{"param":"fixed"}[@recovered]'` attaches an owner-written action with fixed parameters (separate several with `;;`).

`watch test <id>` runs the check once with single-strike evaluation and prints what would alert, how it would be delivered and the text that would be spoken. Nothing is delivered, stored or written to the watcher's state. `watch events [<id>] [--limit N]` shows recent events and the decision taken for each. Built-in watchers can be edited and disabled but not removed; a template cannot be enabled until its required fields (senders, repositories) are filled in.

Every setting you can change with `config` is documented in [configuration](configuration.md).

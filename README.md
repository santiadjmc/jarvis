<div align="center">

# 🤖 Jarvis

**A local-first AI assistant that actually lives on your hardware.**

Chat, voice, tools, memory, and device control — all wired to the model you choose.

[![CI](https://github.com/santiadjmc/jarvis/actions/workflows/ci.yml/badge.svg)](https://github.com/santiadjmc/jarvis/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Node.js 22.19+](https://img.shields.io/badge/node-%3E%3D22.19-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Flutter stable (Dart 3.13+)](https://img.shields.io/badge/Flutter-stable%20%C2%B7%20Dart%203.13%2B-02569B?logo=flutter&logoColor=white)](https://flutter.dev/)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

</div>

Jarvis is a self-hosted AI assistant with a TypeScript server and a Flutter client for Android, Linux, and other desktop platforms. It talks to any OpenAI-compatible model endpoint — Ollama by default — and connects the client over a WebSocket protocol for chat, voice, device tools, and approvals.

No hosted Jarvis service. No telemetry. No account. Just your machine, your model, and your data.

## ✨ Why Jarvis?

| | |
| --- | --- |
| 🔒 **Yours** | Runs on your hardware. Conversations, memory, tasks, and files stay local. |
| 🧠 **Model-agnostic** | Ollama, LM Studio, vLLM, llama.cpp, OpenRouter, OpenAI — if it speaks the OpenAI API, Jarvis can use it. |
| 🛠️ **Actually useful** | Not just chat. Jarvis can search, read, write, run commands, manage Git, send email, control a browser, and use your phone. |
| 📱 **Everywhere** | A HUD-style Flutter client for Android and desktop, with voice input and device-side tools. |
| 🛡️ **You stay in control** | Risky tools ask for approval. Tool access is allowlistable. Network tools block private addresses by default, and prompt-injection guardrails limit what external content can make Jarvis do. |

## 🚀 What it can do

- 🧠 **Bring your own brain** — point `AI_BASE_URL` at a local or hosted OpenAI-compatible endpoint.
- ⚡ **Fast + deep routing** — a resident fast model for everyday chat, a deeper model for reasoning-heavy work.
- 💬 **Streaming chat** — tool calling, cancellation, automatic context compaction, and a per-conversation queue so messages run one at a time, in order.
- 🎙️ **Voice in, voice out** — speech-to-text in the client (the platform recognizer on Android/iOS, on-device Whisper on Linux) and optional server-side speech engines (local sherpa-onnx, Piper and whisper.cpp, or your own OpenAI-compatible, Deepgram and ElevenLabs keys) that desktop clients can offload to.
- 🛠️ **A real toolbox** — files, shell, code search, web search, HTTP, memory, scheduling, calendar, Git, Gmail, Google Calendar, Drive, YouTube, and a headless browser.
- 📱 **Device superpowers** — SMS, calls, contacts, location, notifications, clipboard, app launching, and accessibility actions, gated by capability.
- 🧰 **Memory, routines & subagents** — a local facts store with embedding recall, one-off and recurring tasks, and delegated subagents.
- 🗂️ **Chat history** — conversations are stored locally, survive restarts, and can be listed, opened and resumed from the client.
- 🖼️ **Images and files** — attach images and text files to a message; vision-capable models see the images, and browser screenshots come back as attachments.
- 💻 **Linux, macOS and Windows** — the shell, process, file and system tools pick the right shell, opener and process listing for the host.
- 🛡️ **Guardrails** — approval prompts for risky tools, file-access roots, SSRF protection, and provenance tracking for conversations that have read external content.
- 🎨 **HUD-style client** — chat, settings, setup, and voice in a focused interface.

## 🏗️ Architecture

```text
┌──────────────────────────┐  WebSocket / JSON (Bearer key)  ┌──────────────────────────┐
│  Flutter client          │ ◄──── wss:// or ws:// /ws ────► │  TypeScript server       │
│  Android / Linux / ...   │                                 │  Express + ws            │
│                          │                                 │                          │
│  chat · voice · device   │                                 │  AI orchestrator         │
│  approvals · automation  │                                 │  tools · memory · tasks  │
└──────────────────────────┘                                 └────────────┬─────────────┘
                                                                          │
                                                          OpenAI-compatible HTTP API
                                                                          │
                                                              ┌───────────▼───────────┐
                                                              │ Ollama / LM Studio /  │
                                                              │ vLLM / OpenAI / ...   │
                                                              └───────────────────────┘
```

**The loop:**

1. The client connects to `/ws` with an `Authorization: Bearer <key>` header and sends a message.
2. The message waits its turn in the conversation's queue, then the server routes it to the fast or deep model.
3. The model calls tools; the server executes them or asks you to approve.
4. Results stream back, and long conversations compact themselves.

- `src/backend` — server, agent loop, tools, memory, scheduling, voice, and tests.
- `src/app` — the Flutter client.
- `tool` — standalone Node end-to-end scripts for WebSocket, TTS, and device flows (`src/app/tool` has Dart equivalents).

## 🧰 The toolbox

| Area | Tools |
| --- | --- |
| 🌐 **Web** | `web_search` (via SearXNG), `fetch_url`, `http_request`, `get_weather`, `convert_currency`, `get_public_ip` |
| 📂 **Files & code** | `read_file`, `write_file`, `append_file`, `copy_file`, `move_file`, `delete_file`, `list_dir`, `search_files`, `grep_files`, `run_command`, `git_status`, `git_diff`, `git_log`, `git_commit` |
| 🧠 **Memory & time** | `remember`, `recall`, `forget`, `list_memories`, `search_history`, `schedule_task`, `list_scheduled_tasks`, `cancel_scheduled_task`, `create_event`, `list_events`, `delete_event` |
| 🤝 **Subagents** | `delegate_task`, `list_agents`, `get_subagent_result`, `get_subagent_status`, `cancel_subagent` |
| 📬 **Communication** | `send_email`, `gmail_list_messages`, `gmail_read_message`, `gmail_send`, `google_account_status`, `google_calendar_*`, `google_drive_*`, `youtube_*` |
| 🖥️ **Browser** | `browser_open`, `browser_click`, `browser_type`, `browser_extract_text`, `browser_screenshot`, `browser_list_pages`, `browser_close` |
| 📱 **Device** | `device_get_battery`, `device_get_location`, `device_send_sms`, `device_send_whatsapp_message`, `device_call_number`, `device_list_contacts`, `device_launch_app`, `device_show_notification`, `device_read_screen`, `device_tap`, `device_type_text`, and more |
| ⚙️ **System & utility** | `get_system_info`, `get_time`, `list_processes`, `kill_process`, `launch_app`, `list_devices`, `ping_host`, `check_port`, `calculate`, `convert_units`, `generate_uuid`, `generate_password` |

Enable or restrict tools with `JARVIS_TOOLS` and `JARVIS_DEVICE_TOOLS`. Device tools are only offered to the model while a connected device has the matching capability.

## ⚡ Quick start

### Requirements

| Component | Needed for | Notes |
| --- | --- | --- |
| **Node.js 22.19+** | the server | `engines.node` is `>=22.19` (CI runs Node 24). |
| A model endpoint | chat | Any OpenAI-compatible `/v1` API. [Ollama](https://ollama.com/) is the path of least resistance. |
| An embedding model (for example `nomic-embed-text` on Ollama) | memory recall (optional) | Set it as the `embedding` role. Without one, memory search is keyword-only, and `jarvis doctor` and the startup log warn about it. |
| **Flutter** (stable, Dart SDK ≥ 3.13.2) | the client | Set by `environment.sdk` in `src/app/pubspec.yaml`. |
| [SearXNG](https://docs.searxng.org/) with JSON output | `web_search` (optional) | Defaults to `http://127.0.0.1:8080`. |
| [Piper](https://github.com/rhasspy/piper) + a voice model | server TTS (optional) | Off unless `TTS_ENABLED=true`. |
| [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (optional npm dependency) | server STT and TTS | Off unless `STT_ENABLED` / `TTS_ENABLED` is set. Models are downloaded with `jarvis voice models download <name>`. |
| Chrome runtime libraries | `browser_*` tools (optional) | Puppeteer downloads Chromium; see [pptr.dev/troubleshooting](https://pptr.dev/troubleshooting). |
| Redis | caching (optional) | Falls back to an in-memory cache when unreachable. |

Speech-to-text runs in the client: Android/iOS use the platform recognizer (`speech_to_text`), and Linux uses on-device Whisper (`whisper_ggml`, which downloads the `base.en` model on first use). The server does not need Whisper.

### 1. Wake up the server

```bash
git clone https://github.com/santiadjmc/jarvis.git
cd jarvis
npm install
npm run jarvis -- setup
```

The setup wizard creates `.env`, generates your master key (shown once; it's what you enter in the app), adds your first AI provider (Ollama, OpenAI-compatible, Anthropic or OpenAI), discovers and assigns models, and configures optional features. No hand-editing of `.env` needed. Later, `npm run jarvis` opens a menu for providers, models, settings, data and a `doctor` health check.

For local models with Ollama, pull what you want to use first, then pick it in the wizard (`jarvis models discover` lists what a provider offers). For example:

```bash
ollama pull llama3.2
ollama pull nomic-embed-text
```

Nothing is assumed: if you set no model, Jarvis has none until you assign one with `jarvis models roles --fast <provider/model>`.

Prefer to configure by hand? Copy `.env.example` to `.env` and see the [configuration section](#-configuration) below.

Start it:

```bash
npm run dev            # tsx watch, restarts on file changes
npm start              # plain run
npm run start:managed  # under the built-in process manager (auto-restart, PM_* settings)
```

The server listens on `http://0.0.0.0:3000` by default. Check it with:

```bash
curl http://127.0.0.1:3000/health
```

### 2. Bring the client to life

```bash
cd src/app
flutter pub get
flutter run
```

In the app, enter the server address shown in the server log (for example `192.168.1.20:3000`) and the API key (your `JARVIS_MASTER_KEY`). The client uses encrypted `wss://` by default, but the stock server only speaks plain HTTP. For a server on your own LAN, turn on **Insecure LAN (ws://)** in the app settings; otherwise put the server behind a TLS reverse proxy and enter its `https://` address. Installs from before this setting existed are switched to Insecure LAN automatically if their saved address had no scheme or used `ws://`.

On Linux, the app stores the API key with libsecret. Building needs `libsecret-1-dev` (`sudo apt install libsecret-1-dev` on Debian/Ubuntu), and running needs `libsecret-1-0` plus a keyring such as GNOME Keyring or KWallet. If the keyring is locked or missing, the app falls back to its regular preferences file after a short timeout.

### Desktop app (preview)

The desktop app (Tauri 2, React and TypeScript for Windows, macOS and Linux) lives in `src/desktop`. It already covers chat with streaming markdown, tool approvals, file and image attachments, saved chats with search, and proactive messages; the rest is still in progress, and the Flutter app above remains the mobile client.

```bash
cd src/desktop && npm ci && cd ../..
npm run desktop:dev      # run the app with hot reload
npm run desktop:build    # build an installable bundle
npm run desktop:test     # typecheck, lint, unit tests and Rust tests
```

You need Node.js and a stable [Rust toolchain](https://rustup.rs). On Debian and Ubuntu, install the Tauri build libraries first: `sudo apt install build-essential curl wget file libwebkit2gtk-4.1-dev libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev`. On first launch, enter the server address and your API key; the key is stored in the system keychain (Windows Credential Manager, macOS Keychain or the Linux Secret Service) and never reaches the web view: attachments are uploaded and downloaded by the native side. Shortcuts: Ctrl/Cmd+N starts a new chat, Ctrl/Cmd+K searches chats, Esc stops a running reply, and Ctrl/Cmd+Shift+Backspace deletes the current chat.

### 3. Say hello

Open the chat and ask it something. Then try something useful: “What’s in my Downloads folder?”, “Remind me at 6pm to call Alex”, or “Summarize the top story on Hacker News.”

## 🔑 Authentication

- Jarvis is a private, single-owner assistant: there is one shared admin key. `JARVIS_MASTER_KEY` in `.env` is loaded at startup, and it is the key you enter in the app on every device. It is kept only as a SHA-256 hash in memory and compared in constant time. There are no per-device keys or pairing; rotate the key with `jarvis config set JARVIS_MASTER_KEY --generate` and restart.
- If `JARVIS_MASTER_KEY` still has the placeholder value from `.env.example`, the server logs an error and refuses to load it, so no client can connect until you set a real secret. Keys shorter than 32 characters log a warning.
- WebSocket clients connect to `/ws` and send the key as an `Authorization: Bearer <key>` header on the upgrade request, or as a `jarvis.bearer.<key>` subprotocol next to `jarvis.v1` for clients that cannot set headers (browsers and webviews). Keys in the URL query (`?key=`) are rejected with an "outdated client" message.
- The app connects over `wss://` by default. Use **Insecure LAN (ws://)** only on a network you trust, or terminate TLS at a reverse proxy.
- Browser origins are checked for both the HTTP API and the WebSocket: `localhost`, `127.0.0.1`, `[::1]` on any port and the Tauri webview origins are always allowed, and `CORS_ORIGINS` adds more (`*` allows any origin).
- Each connection is rate limited (`JARVIS_WS_RATE_PER_SEC`, `JARVIS_WS_RATE_BURST`): frames over the limit get a `RATE_LIMITED` error with a retry hint, a sustained flood closes the socket with code 4008, and `JARVIS_WS_MAX_TURNS` caps the chat turns one connection may have running or queued (`TOO_MANY_TURNS`).
- Never commit your real `.env`.

## 🧭 The `jarvis` CLI

`npm run jarvis` (or `jarvis` once linked) manages the server's configuration and data without hand-editing files. With no command in a terminal it opens an interactive menu; every command also works non-interactively and takes `--json`.

| Command | What it does |
| --- | --- |
| `setup` | First-run wizard: data directory, server settings, master key, provider, models, roles and optional features. |
| `providers [list\|add\|edit\|remove\|test]` | Manage model providers. Secrets come from a masked prompt, `--api-key-stdin` or `--api-key-from-env NAME`. |
| `models [list\|discover\|add\|alias\|remove\|roles]` | Register models and assign the `fast`, `deep`, `embedding` and `subagent` roles. |
| `config [list\|get\|set\|unset\|edit\|path]` | Read and change any `.env` setting, validated, secrets masked, with an automatic backup. |
| `data [stats\|memories\|conversations\|reembed\|export\|clear]` | Inspect, search, export and clear what Jarvis stored. `clear` always writes a backup first. |
| `doctor` | Validate config, env, database, providers and embeddings (`--offline` skips network checks). |
| `status` | Is the server answering `/health`, and what does the process manager say? |
| `agents [list\|show\|create\|edit\|...]` | Manage subagent presets. |

The CLI edits files on disk, so a running server picks up most changes only after a restart (changing a model role from the app reloads providers without one). The prompt library is only loaded for interactive use, so scripted calls need nothing extra.

```bash
npm run jarvis -- providers add --type anthropic --id claude --api-key-stdin <<< "$KEY"
npm run jarvis -- models roles --fast claude/claude-sonnet-5-5 --embedding local/nomic-embed-text
npm run jarvis -- data reembed --dry-run
npm run jarvis -- status --json
```

## 🔧 Configuration

> Every setting below can be read and changed with `npm run jarvis -- config` (validated, secrets masked, backed up).

All configuration lives in environment variables, loaded from `.env` in the repo root. [`.env.example`](.env.example) has every setting with longer comments. Defaults below are what the code uses when a variable is unset or blank.

### Server and auth

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP/WebSocket listen port. |
| `HOST` | `0.0.0.0` | Listen address. Use `127.0.0.1` if only local clients connect. |
| `TRUST_PROXY` | off | `1`/`true`/`yes`/`on` when running behind a reverse proxy: loopback requests are then never treated as local. |
| `CORS_ORIGINS` | *(empty)* | Comma-separated extra browser origins for the HTTP API and WebSocket, on top of localhost on any port. `*` allows any origin. |
| `JARVIS_MASTER_KEY` | *(none)* | Admin API key loaded at startup. The `.env.example` placeholder is refused. |
| `API_KEY_PREFIX` | `jvs` | Prefix for master keys generated by the CLI. |
| `NODE_ENV` | — | `production` sets the log level to `info` and drops debug logs; otherwise `debug`. |

### Model backend

| Variable | Default | Purpose |
| --- | --- | --- |
| `AI_BASE_URL` | `${OLLAMA_BASE_URL}/v1` → `http://127.0.0.1:11434/v1` | OpenAI-compatible API root (must expose `/v1/chat/completions`). |
| `AI_PROVIDER` | `auto` | `auto`, `ollama` or `openai`. `auto` probes `<base>/api/version` once at startup (falls back to `openai` on failure). Non-Ollama providers never get Ollama-only params (`keep_alive`), `/api/*` calls, or the warm-up/keep-alive loop; embeddings use `/v1/embeddings`. |
| `AI_API_KEY` | `ollama` | Bearer token for the model endpoint. Ollama ignores it. |
| `AI_MODEL` | *(none)* | Fast, always-resident model. Falls back to the legacy `OLLAMA_DEFAULT_MODEL`. |
| `AI_DEEP_MODEL` | same as `AI_MODEL` | Model for reasoning-heavy work. Falls back to the legacy `OLLAMA_DEEP_MODEL`. |
| `JARVIS_ROUTING` | `heuristic` | `heuristic` (no extra model call), `classifier` (the fast model decides, cached per session), `fast` or `deep`. The older `auto`, `always_fast` and `always_deep` still work. |
| `AI_TIMEOUT` | `120000` | Model request timeout in ms. Falls back to the legacy `OLLAMA_TIMEOUT`. |
| `OLLAMA_BASE_URL` | `AI_BASE_URL` without `/v1` | Native Ollama API, used for embeddings and model discovery. |
| `OLLAMA_EMBEDDING_MODEL` | *(none)* | Embedding model for memory recall. Unset means no embedding role and keyword-only recall. |

> **Multiple providers / models:** Anthropic (API key), OpenAI and any number of OpenAI-compatible endpoints can be configured side by side with `<provider>/<model>` refs. The `AI_*` variables above keep working when no config file exists; they only define the models you actually set.

> **Changing the embedding model:** every memory vector is stored with the model that produced it, and recall only compares vectors from the current embedding model, so two models never mix. After the `embedding` role changes, Jarvis re-embeds in the background (rate limited, resumable, progress in the log). `jarvis data reembed` does the same from the CLI, and `--dry-run` shows what is pending.

### Agent, tools and chat

| Variable | Default | Purpose |
| --- | --- | --- |
| `JARVIS_TOOLS` | `*` | Server tools: `*`, `none`, `a,b` (allow only), or `-a,-b` (all except). |
| `JARVIS_DEVICE_TOOLS` | `*` | Same syntax, for tools that run on the connected device. |
| `JARVIS_AUTO_APPROVE` | off | `1`/`true`/`yes` skips approval prompts for risky tools. |
| `JARVIS_MAX_TOOL_TURNS` | unlimited | Max LLM↔tool round-trips per response (live chat, tasks, subagents). Blank or `0` means no limit. |
| `JARVIS_MAX_SUBAGENTS` | `3` | Max subagents running at once; more are queued. |
| `JARVIS_SUBAGENT_QUEUE_MAX` | `10` | Max subagent runs waiting for a slot before `delegate_task` is refused. |
| `JARVIS_SUBAGENT_TIMEOUT_MS` | `600000` | Default wall-clock limit per subagent run (an agent's `timeoutMs` overrides it). |
| `JARVIS_SUBAGENT_MAX_DEPTH` | `2` | Max nesting of subagents that start subagents (only agents with `canSpawn`). |
| `JARVIS_SEARXNG_URL` | `http://127.0.0.1:8080` | SearXNG instance for `web_search` (enable the JSON format). |
| `JARVIS_FETCH_ALLOW_PRIVATE` | off | `1` lets `fetch_url`, `http_request` (and redirects), `check_port` and the headless browser reach private/loopback addresses. |
| `JARVIS_BROWSER_NO_SANDBOX` | off | `1` runs Chromium without its sandbox. Chromium refuses its sandbox as root, so run Jarvis as a regular user; set this only if you must run as root or on a host without user namespaces. A warning is logged at startup whenever the sandbox is off or cannot work. |
| `JARVIS_SHELL` | PowerShell | Windows only: `cmd` makes `run_command` use `%ComSpec%` instead of PowerShell. Linux and macOS use bash (or `sh`). |
| `JARVIS_DATA_DIR` | `~/.local/share/jarvis` | Memory, tasks, calendar, agents, Google tokens, TTS cache, screenshots, logs (`logs/`) and process manager state (`run/`). |
| `JARVIS_DB_PATH` | `<data dir>/jarvis.db` | SQLite database (memories, chat history, tasks, calendar, subagent runs). Legacy `memory.json`/`tasks.json`/`calendar.json` are imported once on first start (backup in `<data dir>/backups/`). |
| `JARVIS_HISTORY_PERSIST` | on | `0` stops saving chat history to the database. |
| `JARVIS_JSON_MIGRATION` | on | `0` skips the one-time legacy JSON import. |
| `JARVIS_MEMORY_MAX` | `2000` | Max stored memories (oldest, least important unpinned ones are evicted). |
| `JARVIS_MEMORY_DEDUPE_SIM` | `0.93` | Embedding similarity at which `remember` merges into an existing memory. |
| `JARVIS_FS_ROOTS` | `$HOME`, cwd, temp dir, plus `/var/log`, `/etc`, `/opt`, `/mnt` on Linux and `/etc`, `/var/log`, `/opt`, `/Volumes` on macOS | Comma-separated roots the approval-free file tools may read. `/` allows everything. Secrets are always refused (see below). |
| `JARVIS_STREAM_IDLE_TIMEOUT_MS` | `180000` | Abort a chat request after this long without progress. Must exceed the 60 s approval and 90 s device-tool waits. |
| `JARVIS_CHAT_QUEUE_MAX` | `5` | Messages that may wait behind the running one in a conversation; more get `CONVERSATION_BUSY`. `0` rejects any message while a reply runs. |
| `JARVIS_NUM_CTX` | model's configured context (32000 if unknown) | Effective backend context window (e.g. Ollama `num_ctx`); caps compaction budgets. |
| `JARVIS_COMPACT_THRESHOLD` | `0.55` | Fraction of context that triggers summarization. |
| `JARVIS_COMPACT_BATCH` | `10` | Minimum new messages between compactions. |
| `JARVIS_MEMORY_AUTOLOAD` | on | `0` stops auto-recalling memories at the start of each run. |
| `JARVIS_MEMORY_TOP_K` | `3` | Memories recalled per run. |
| `JARVIS_MEMORY_MIN_SCORE` | `0.4` | Minimum similarity for recall. |
| `JARVIS_REEMBED_BATCH`, `JARVIS_REEMBED_DELAY_MS` | `16`, `500` | Memories re-embedded per batch, and the pause between batches, after the embedding model changes. |
| `JARVIS_WS_RATE_PER_SEC`, `JARVIS_WS_RATE_BURST` | `20`, `60` | Per-connection WebSocket frame limit (sustained per second, and burst). `0` disables the limit. |
| `JARVIS_WS_MAX_TURNS` | `4` | Chat turns (running or queued) one connection may have at once. `0` means no limit. |
| `TZ` | system time zone | Time zone reported by `get_time`. |

### Logs and retention

| Variable | Default | Purpose |
| --- | --- | --- |
| `JARVIS_LOG_DIR` | `<data dir>/logs` | Where the rotating log files go. |
| `JARVIS_LOG_RETENTION_DAYS`, `JARVIS_LOG_MAX_SIZE_MB` | `14`, `20` | Days of rotated logs kept and the size at which a file rotates. |
| `JARVIS_LOG_CONSOLE` | on | `0` silences console output (the CLI does this itself). |
| `JARVIS_HISTORY_RETENTION_DAYS` | `0` (keep) | Delete chat conversations untouched for this many days. |
| `JARVIS_SUBAGENT_RETENTION_DAYS` | `30` | Delete finished subagent runs older than this. `0` keeps them. |

### Prompt-injection guardrails

| Variable | Default | Purpose |
| --- | --- | --- |
| `JARVIS_PROVENANCE_GUARDS` | on | `0` turns the guardrails off (taint is still logged). |
| `JARVIS_TAINTED_TASK_MAX` | `3` | Max scheduled tasks created from tainted conversations. |
| `JARVIS_TAINTED_TASK_MIN_INTERVAL_MIN` | `60` | Minimum repeat interval (minutes) for those tasks. |
| `JARVIS_TAINTED_SUBAGENT_MAX` | `1` | Max subagents from tainted conversations at once. |
| `JARVIS_TAINTED_RUN_TOOLS` | `get_time,calculate,convert_units,generate_uuid,list_events,list_scheduled_tasks,recall` | The only tools those tasks and subagents may use. |
| `JARVIS_TAINTED_MAX_OUTBOUND_CHARS` | `4096` | Longer URLs and `browser_type` text are blocked in tainted conversations. |

### Voice (server STT and TTS)

The server can do speech-to-text and text-to-speech for clients that offload voice (the desktop app has a setting for it; the mobile app always runs voice on the device). Wake-word detection stays on the client. Audio travels over the WebSocket as binary frames, and every engine is optional: local engines are free and self-hosted, cloud engines only activate when you set your own key. `jarvis voice status` shows which engines are usable and why not; `voice` appears in the `connected` features when at least one is.

| Variable | Default | Purpose |
| --- | --- | --- |
| `STT_ENABLED` | off | Enables speech-to-text. |
| `STT_ENGINE` | `auto` | `auto` (first available), `sherpa` (local, streaming), `whispercpp` (your whisper.cpp server), `openai` (any OpenAI-compatible `/v1/audio/transcriptions`: OpenAI, Groq, faster-whisper-server, speaches), `deepgram` (streaming, needs a key). |
| `STT_SHERPA_MODEL` | `whisper-base` | Preferred model (catalog name or directory). Install with `jarvis voice models download <name>`; models live in `<data dir>/voice/models` (`VOICE_MODEL_DIR` overrides). Whisper models are multilingual and return final text only; `streaming-zipformer-en-20m` is English only with live partials. Other installed models are used for languages the preferred one does not cover. |
| `STT_LANGUAGE` | `auto` | Default spoken language when the client sends none (`auto` lets Whisper detect it). |
| `STT_WHISPERCPP_URL` | unset | Address of your whisper.cpp server. |
| `STT_OPENAI_BASE_URL`, `STT_OPENAI_API_KEY`, `STT_OPENAI_MODEL` | unset, unset, `whisper-1` | OpenAI-compatible transcription endpoint; the key can stay blank for a local server. |
| `STT_DEEPGRAM_API_KEY`, `STT_DEEPGRAM_MODEL` | unset, `nova-3` | Deepgram streaming. |
| `STT_MAX_SECONDS`, `STT_MAX_BYTES_PER_SEC`, `STT_IDLE_TIMEOUT_MS` | `60`, `192000`, `10000` | Longest utterance, upload bytes per second per connection, and how long a request may sit without audio. |
| `JARVIS_WS_AUDIO_FRAMES_PER_SEC`, `JARVIS_WS_AUDIO_FRAME_BURST` | `200`, `400` | Audio frames have their own budget, separate from `JARVIS_WS_RATE_PER_SEC`. |
| `TTS_ENABLED` | off | `1`/`true`/`yes` enables text-to-speech. |
| `TTS_ENGINE` | `piper` | `piper`, `sherpa` (Kokoro and VITS voices), `openai` (any OpenAI-compatible `/v1/audio/speech`), `elevenlabs` (needs a key) or `auto`. |
| `TTS_VOICE` | `en_US-ryan-high` | Piper voice name (`<voice>.onnx`). |
| `TTS_SPEED` | `1.0` | Piper length scale and sherpa/OpenAI speed. |
| `TTS_PIPER_BIN` | first found of `~/.local/share/piper-venv/bin/piper`, `/usr/local/bin/piper`, `/usr/bin/piper`, else `piper` on `PATH` | Path to the Piper binary. |
| `TTS_MODEL_DIR` | `<data dir>/piper` | Directory containing Piper voice models. |
| `TTS_SHERPA_MODEL`, `TTS_SHERPA_SPEAKER` | `kokoro-int8-multi-lang-v1_0`, `0` | sherpa-onnx voice model and the default speaker id. All installed voices are offered and picked by the language of the text (Spanish text gets a Spanish voice). |
| `TTS_VOICE_EN`, `TTS_VOICE_ES` (any `TTS_VOICE_<lang>`) | unset | Voice id to use for that language instead of the first matching one. |
| `TTS_OPENAI_BASE_URL`, `TTS_OPENAI_API_KEY`, `TTS_OPENAI_MODEL`, `TTS_OPENAI_VOICE` | unset, unset, `tts-1`, `alloy` | OpenAI-compatible speech endpoint. |
| `TTS_ELEVENLABS_API_KEY`, `TTS_ELEVENLABS_VOICE_ID`, `TTS_ELEVENLABS_MODEL` | unset, `21m00Tcm4TlvDq8ikWAM`, `eleven_flash_v2_5` | ElevenLabs streaming. |
| `TTS_CACHE_MAX_AGE_DAYS`, `TTS_CACHE_MAX_MB` | `30`, `200` | The speech cache in `<data dir>/tts` drops files older than this and the oldest files beyond this size. `0` disables a limit. |

### Integrations

| Variable | Default | Purpose |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` | *(none)* | OAuth client for Gmail, Calendar, Drive and YouTube. All three are required. `.env.example` uses `http://localhost:3000/oauth/google/callback` as the redirect. |
| `GOOGLE_REFRESH_TOKEN_DAYS` | *(from Google)* | Override for refresh-token lifetime, used to remind you to reconnect (e.g. `7` for apps still in "Testing"). |
| `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS` | *(none)* | SMTP server for `send_email`. All three are required. |
| `SMTP_PORT` | `587` | SMTP port. |
| `SMTP_SECURE` | off | `1`/`true` for implicit TLS. |
| `SMTP_FROM` | `SMTP_USER` | Sender address. |
| `REDIS_URL` | `redis://${REDIS_HOST}:${REDIS_PORT}` | Optional Redis cache. |
| `REDIS_HOST`, `REDIS_PORT` | `127.0.0.1`, `6379` | Used when `REDIS_URL` is unset. |

### Process manager (`npm run start:managed`)

It runs the server through the bundled `tsx` and keeps its pid, status and failure files in `<data dir>/run`, so it behaves the same from any working directory. `jarvis status` shows its state.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PM_MAX_RESTARTS` | `5` | Restarts before giving up. |
| `PM_RESTART_DELAY` | `3000` | Delay between restarts (ms). |
| `PM_HANG_TIMEOUT` | `0` (off) | Restart if there is no output for this many ms. |
| `PM_WEBHOOK_URL` | *(none)* | Webhook (Discord-style JSON `content`) notified when the server exhausts its restarts. |

### End-to-end scripts

| Variable | Default | Purpose |
| --- | --- | --- |
| `JARVIS_API_KEY` | *(required)* | API key used by the `tool/e2e_*.js` scripts. |
| `JARVIS_WS_SCHEME` | `ws` | WebSocket scheme used by the `tool/e2e_*.js` scripts: `ws` or `wss` (for a server behind a TLS reverse proxy). |
| `JARVIS_WS_INSECURE_TLS` | `0` | Set to `1` to let the `tool/e2e_*.js` scripts accept a self-signed or otherwise untrusted certificate over `wss`. |

## ✅ Tests and checks

Backend:

```bash
npm run typecheck
npm test
```

Flutter client:

```bash
npm run analyze:app
npm run test:app
```

Backend tests use Node's built-in test runner through `tsx` (`src/backend/tests/*.test.ts`) and cover security, egress and provenance guards, the conversation queue, idempotency, wiring, and regressions. They don't need a model or network.

Or run the Flutter commands directly from `src/app`:

```bash
flutter analyze
flutter test
```

Manual end-to-end scripts against a running server. They connect over plain `ws://` by default; set `JARVIS_WS_SCHEME=wss` to reach a server behind TLS, and add `JARVIS_WS_INSECURE_TLS=1` only if its certificate is self-signed:

```bash
JARVIS_API_KEY=<key> node tool/e2e_ws.js 127.0.0.1:3000 "hello"
JARVIS_API_KEY=<key> node tool/e2e_tts.js 127.0.0.1:3000 "say something"
JARVIS_API_KEY=<key> node tool/e2e_device.js <host> <mode> <prompt>
JARVIS_API_KEY=<key> JARVIS_WS_SCHEME=wss node tool/e2e_ws.js jarvis.example.com "hello"
```

## 🛡️ Security notes

- Jarvis is designed for a trusted local network. Do not expose the server directly to the public internet without a reverse proxy, TLS, and an authentication review.
- Behind a reverse proxy, set `TRUST_PROXY=1`. Otherwise a proxy on the same host makes every request look local. Jarvis also refuses to treat a request as local when it carries `X-Forwarded-For`, `Forwarded` or `X-Real-IP` headers, so `/oauth/google/start` then always needs the one-time link from the app's "Connect Google" button.
- `.env` contains secrets. It is git-ignored; keep it that way and rotate any key that has ever been committed.
- The server binds to `0.0.0.0` by default so phones on the LAN can connect. Set `HOST=127.0.0.1` if you only use the desktop client.
- `fetch_url`, `http_request`, `check_port` and the headless browser block loopback, private, link-local, and other reserved addresses by default (redirects and browser subresources included). Set `JARVIS_FETCH_ALLOW_PRIVATE=1` only if you understand the SSRF risk. `ping_host` is exempt so you can check LAN devices; it still resolves the name first and never passes option-like hosts to `ping`.
- The Android client requests sensitive permissions (SMS, calls, contacts, location, accessibility) because device tools use them. Review the manifest and disable capabilities you do not need.
- Risky tools require approval (a request times out after 60 s). Keep `JARVIS_AUTO_APPROVE=0` unless you fully trust the model and the prompts it receives.
- The approval-free file tools (`read_file`, `list_dir`, `search_files`, `grep_files`) only read inside `JARVIS_FS_ROOTS`, and always refuse secrets: `.env` files, `~/.ssh`, `/etc/shadow`, `/etc/gshadow`, SSH host keys, TLS private keys, `.pem`/PEM key files, `JARVIS_DATA_DIR` and `/proc`.
- **Prompt-injection guardrails.** A conversation that has read external content (mail, web pages, search, Drive, browser, device screen or clipboard) is marked *tainted*. Scheduled tasks and subagents created from it are capped and run with only `JARVIS_TAINTED_RUN_TOOLS` (offline, read-only); memories it saves are stored as untrusted and shown to the model as quoted notes, not instructions. Outbound calls (`fetch_url`, `http_request`, `browser_open`, `device_open_url`, `browser_type`) are blocked only if they would send secret-looking values or data read from local files, git, the clipboard or memory (an approved call is only checked for secrets). Secret-looking strings are redacted from tool results. Every guarded action is logged as `Provenance guard: ...`.
- The headless browser keeps Chromium's sandbox on. Opting out with `JARVIS_BROWSER_NO_SANDBOX=1` is explicit and logged at startup; run Jarvis as a non-root user instead where you can.

Please report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## 🗂️ Project layout

```text
.
├── src/backend/            TypeScript server
│   ├── ai/                 orchestrator, model routing, conversation compaction
│   ├── agent/              memory, scheduler, calendar, Google, subagents, browser
│   ├── auth/               the admin API key
│   ├── config/             config file, schema and .env helpers
│   ├── db/                 SQLite schema, migrations and repositories
│   ├── attachments/        image and file uploads
│   ├── managers/           logging and cache (Redis or in-memory)
│   ├── server/             Express (health, OAuth), CORS origins, WebSocket
│   ├── tools/              tool registry, approval/result brokers, implementations
│   ├── utils/              file, network, egress and provenance guards, platform helpers, housekeeping
│   ├── voice/              STT/TTS engines, sessions and model catalog
│   ├── tests/              backend tests
│   ├── index.ts            server entry point (npm start / npm run dev)
│   └── ProcessManager.ts   supervisor (npm run start:managed)
├── src/cli/                the `jarvis` configuration CLI (npm run jarvis)
├── src/shared/protocol/    WebSocket message schemas and the typed client
├── src/desktop/            Tauri desktop app (React, TypeScript, Rust)
├── src/app/                Flutter client
│   ├── lib/chat/           chat state
│   ├── lib/core/           app config and settings migration
│   ├── lib/protocol/       WebSocket protocol types
│   ├── lib/services/       WebSocket, voice, device tools, automation, background
│   ├── lib/ui/             screens and theme
│   ├── test/               Flutter tests
│   └── tool/               Dart end-to-end scripts
├── tool/                   end-to-end scripts
└── .github/                CI and community templates
```

## 🤝 Contributing

Jarvis is better with company. Whether it’s a bug report, a tool idea, a documentation fix, or a pull request, contributions are welcome.

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a PR, and follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## 📄 License

Jarvis is licensed under the **GNU Affero General Public License v3.0 only** (`AGPL-3.0-only`). See [LICENSE](LICENSE).

If you run a modified version of Jarvis as a network service, the AGPL requires you to make the corresponding source available to users of that service.

---

<div align="center">

**Created with ❤️ by [Santiago Morales](https://github.com/santiadjmc)**

If Jarvis is useful to you, consider giving it a ⭐

</div>

# Architecture

Jarvis is a TypeScript server plus two clients: a Flutter app for mobile and a Tauri 2 desktop app. Clients talk to the server over one WebSocket; the server talks to your model over an OpenAI-compatible HTTP API, the Anthropic or OpenAI APIs, or the Claude Code CLI.

```text
┌──────────────────────────┐  WebSocket / JSON (Bearer key)  ┌──────────────────────────┐
│  Clients                 │ ◄──── wss:// or ws:// /ws ────► │  TypeScript server       │
│  Flutter (mobile)        │                                 │  Express + ws            │
│  Tauri + React (desktop) │                                 │                          │
│  chat · approvals · ...  │                                 │  AI orchestrator         │
│  voice + device (mobile) │                                 │  tools · memory · tasks  │
└──────────────────────────┘                                 └────────────┬─────────────┘
                                                                          │
                                                          OpenAI-compatible HTTP API
                                                                          │
                                                              ┌───────────▼───────────┐
                                                              │ Ollama / LM Studio /  │
                                                              │ vLLM / OpenAI / ...   │
                                                              └───────────────────────┘
```

## The loop

1. The client connects to `/ws` with an `Authorization: Bearer <key>` header (or the `jarvis.bearer.<key>` subprotocol from a webview) and sends a message. See [authentication](authentication.md).
2. The message waits its turn in the conversation's queue, then the server routes it to the fast or deep model.
3. The model calls tools; the server executes them or asks you to approve, depending on the [autonomy level](configuration.md#autonomy). Executed calls are written to the audit log.
4. Results stream back, and long conversations compact themselves.

## Providers

Each provider type has an adapter in `src/backend/ai/providers`, resolved from `<provider>/<model>` refs. The HTTP adapters (`anthropic`, `openai`, `openai-compatible`) return tool calls and the agent loop runs them. The `claude-cli` adapter is a harness: it starts `claude -p` with stream-json in and out, keeps one CLI session per conversation, and exposes Jarvis's tools to it through a loopback MCP server. Claude runs its own tool loop and calls back into the agent loop for every tool call, so approvals, autonomy rules, device tools and the saved history behave as with any other provider. Cancelling kills the CLI's process group. Claude Code's own tools stay off; everything it can do arrives through that bridge.

## Spoken turns

A voice request goes through STT, then the normal chat path with a voice flag set. The router can send it to the `voiceFast` role, falling back to the regular model if that one fails early. Reply text is split into clauses as it streams and handed to the TTS engine, so audio starts before the sentence is finished. ElevenLabs can take the text over one websocket per reply. The server tracks the text that was actually spoken, so barge-in cuts both the audio and the saved history at that point. Short fillers cover silent gaps, and irreversible tool calls made from a voice turn wait for a spoken yes or no. With `voiceWarm` on a `claude-cli` provider, one process stays alive between spoken turns instead of starting a new one each time. Settings are in [configuration](configuration.md#voice-conversation).

Local MCP servers (`jarvis mcp`) are connected by Jarvis itself and their tools join the same registry as dynamic entries (`<server>__<tool>`), so they take the same path as built-in tools for every provider.

## Where things live

- `src/backend`: server, agent loop, tools, memory, scheduling, voice and tests.
- `src/shared/protocol`: WebSocket message schemas shared with the desktop app.
- `src/app`: the Flutter mobile client.
- `src/desktop`: the Tauri 2 desktop client.
- `tool`: standalone Node end-to-end scripts for WebSocket, TTS and device flows (`src/app/tool` has Dart equivalents).

The full tree is in [project layout](project-layout.md).

## Awareness and alerts

`src/backend/awareness` is a second, mostly deterministic loop next to the scheduler. It never calls a model.

- **Watchers** (table `watchers`) describe what to check: HTTP, TCP port, ping, the server's own health, disk, memory or load, Gmail history, Google Calendar and GitHub workflow runs. A source runner picks due watchers every couple of seconds, runs the adapter with its stored cursor, and backs off exponentially on errors. After three failures in a row it raises a digest-level "watcher is failing" alert once, and clears it when checks work again.
- **Events** are normalized records (`events`, unique per watcher and dedupe key, so replays are harmless). Events that carry text from outside (mail, calendar invites, CI branch names) are stored with `untrusted` and their taint sources. A rule set (match predicates plus a urgency per event kind) decides whether an event becomes an alert; health checks need consecutive failures to go down and consecutive successes to recover, and metrics use hysteresis.
- **Urgency**: `log` (stored only), `digest`, `notify` (one toast on the best device) and `interrupt` (overlay, spoken text, sticky until acknowledged). Critical is an interrupt that may break quiet hours; only the owner can set it.
- **Alerts** (`alerts`, `alert_deliveries`, `alert_acks`) merge repeats of the same thing into one open alert, apply per-watcher cooldowns and hourly caps (extra interrupts become notifies, extra notifies become digest entries), and hold notify and interrupt alerts during quiet hours (23:00 to 07:30 by default). Recoveries always pass and resolve the alert everywhere.
- **Routing** uses the `device_presence` message each client sends on change and every minute: focused and active desktop first, then a phone with its screen on, then anything else. Devices in do-not-disturb are skipped for notifies. An interrupt goes to the best device immediately, to every device with voice after 60 seconds, then (reserved for the Echo channel) after 3 minutes, and folds into the digest after 10 minutes. Acknowledge, snooze, dismiss or open from any device cancels the ladder and sends `alert_update` to every device. Alerts with nowhere to go wait in the database and arrive as `alert_pending` when a device connects. Clients that did not announce the `alerts` feature in `device_hello` get a `proactive_message` copy instead.
- **Untrusted content** only ever becomes plain, length-capped text in an alert. Event text never reaches a model and never triggers anything. A watcher can run owner-written actions with fixed parameters; those parameters are stored with the watcher, never taken from an event, and the tools used are audited. Creating, editing or removing a watcher from chat (`watcher_create`, `watcher_update`, `watcher_remove`) always asks the owner, in every autonomy level including `full`, and only the admin key can do it.

## The toolbox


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

Enable or restrict tools with `JARVIS_TOOLS` and `JARVIS_DEVICE_TOOLS` (see [configuration](configuration.md)). Device tools are only offered to the model while a connected device has the matching capability.

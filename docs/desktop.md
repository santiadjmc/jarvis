# Desktop app

The desktop app lives in `src/desktop`. It is built with Tauri 2, React and TypeScript, with a Rust side for networking and secrets, and runs on Windows, macOS and Linux. It replaces the Flutter desktop build; Flutter is now the [mobile client](mobile.md).

## What works today

- **Home**: a daily overview with what is coming up (calendar events and scheduled tasks for the next two days), proactive messages from Jarvis, recent chats and server status.
- **Chat** with streaming markdown and code highlighting, tool approvals, file and image attachments, saved chats with a history sidebar and search, and a speaker button to hear a reply when the server has a speech engine.
- **Subagents**: active runs with live progress and a cancel button, plus run history.
- **Models**: providers with health and a connection test, the models behind them, and the fast, deep, subagent and embedding roles (editable with the admin key).
- **Memory**: stats, search, browse and delete what Jarvis remembers; export all chats to a file or delete them all. Both ask for confirmation first.
- **Settings**: server address, the "Allow insecure LAN" switch and key re-entry; appearance; system notifications for proactive messages; full autonomous mode (admin key); the Google account connect flow.

The sidebar still has a Voice entry that is not ready. In Settings, the choice between processing your voice on this computer or on the server is shown but disabled until talking to Jarvis from the app is built.

Adding or editing providers and API keys is done with the [CLI](cli.md), not in the app, so keys never pass through it. The Models screen shows the command to use.

The memory, stats and schedule views need a server that has the `data_stats`, `memories_list`, `memory_delete` and `agenda_get` messages. Stats, memories and delete need the admin key; the schedule needs history access. Against an older server the app says so instead of failing.

## Requirements

- Node.js 22.19 or newer.
- A stable [Rust toolchain](https://rustup.rs).
- On Debian and Ubuntu, the Tauri build libraries:

```bash
sudo apt install build-essential curl wget file libwebkit2gtk-4.1-dev libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
```

## Run and build

From the repo root:

```bash
cd src/desktop && npm ci && cd ../..
npm run desktop:dev      # run the app with hot reload
npm run desktop:build    # build an installable bundle
npm run desktop:test     # typecheck, lint, unit tests and Rust tests
```

Inside `src/desktop` you also have `npm run web:dev` (Vite only), `npm run build:debug`, `npm run format`, `npm run format:check` and `npm run clippy`.

## First launch

Enter the server address and your API key (`JARVIS_MASTER_KEY`). The key is stored in the system keychain (Windows Credential Manager, macOS Keychain or the Linux Secret Service). It stays on the Rust side: the web view never sees it, and the WebSocket connection, attachment uploads and downloads all go through Tauri commands.

## Connection safety

Plain `http://` and `ws://` addresses are blocked unless you turn on "Allow insecure LAN" (on the setup screen or in Settings). Addresses on this computer (`localhost`, `127.0.0.1`, `::1`) always work. A bare host name is treated as `https://`.

Exports are saved to your Downloads folder and never overwrite an existing file.

## Shortcuts

| Shortcut | Action |
| --- | --- |
| Ctrl/Cmd+N | New chat |
| Ctrl/Cmd+K | Search chats |
| Esc | Stop a running reply |
| Ctrl/Cmd+Shift+Backspace | Delete the current chat |

## Layout

- `src/desktop/src`: React app (`screens`, `components`, `state` stores, `lib`).
- `src/desktop/src-tauri`: Rust side (`connection`, `keychain`, `attachments`, `commands`) and its tests.
- `src/desktop/e2e`: harness that runs the app's tests against a real backend.

Tests and checks are in [testing](testing.md). Security notes for the IPC layer are in [security notes](security-notes.md).

# Desktop app

The desktop app lives in `src/desktop`. It is built with Tauri 2, React and TypeScript, with a Rust side for networking and secrets, and runs on Windows, macOS and Linux. It replaces the Flutter desktop build; Flutter is now the [mobile client](mobile.md).

## What works today

- Chat with streaming markdown and code highlighting.
- Tool approvals.
- File and image attachments (uploaded and downloaded by the native side).
- Saved chats with a history sidebar and search.
- Proactive messages from the server.

The sidebar already has a Voice entry, but it is not ready yet.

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

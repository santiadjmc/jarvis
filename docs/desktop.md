# Desktop app

The desktop app lives in `src/desktop`. It is built with Tauri 2, React and TypeScript, with a Rust side for networking and secrets, and runs on Windows, macOS and Linux. It replaces the Flutter desktop build; Flutter is now the [mobile client](mobile.md).

## What works today

- **Home**: a daily overview with what is coming up (calendar events and scheduled tasks for the next two days), proactive messages from Jarvis, recent chats and server status.
- **Presence**: a full-window view built around an animated core that reflects what Jarvis is doing: idle, thinking, replying, using a tool, waiting for your approval, an error, or offline. Next to it you see the connection, the reply as it streams, running tools and subagents, a pending approval you can approve or deny (also with A and D), the latest proactive message, a quick input that sends to the current chat, and the clock. Open it from the sidebar or with Ctrl/Cmd+Shift+P.
- **Summon overlay**: a small always-on-top window you open from anywhere with a global shortcut (Ctrl+Alt+Space by default). Type a message to your current chat or start a new one, watch the reply stream in, and approve or deny a pending action without leaving what you were doing. Esc or clicking away hides it.
- **System tray**: an icon that shows whether Jarvis is connected, working or waiting for you, with a menu to open the app, summon the overlay, open Presence or Settings, pause notifications and quit.
- **Chat** with streaming markdown and code highlighting, tool approvals, file and image attachments, saved chats with a history sidebar and search, and a speaker button to hear a reply when the server has a speech engine.
- **Subagents**: active runs with live progress and a cancel button, plus run history.
- **Models**: providers with health and a connection test, the models behind them, and the fast, deep, subagent and embedding roles (editable with the admin key).
- **Memory**: stats, search, browse and delete what Jarvis remembers; export all chats to a file or delete them all. Both ask for confirmation first.
- **Settings**: server address, the "Allow insecure LAN" switch and key re-entry; appearance; system notifications for proactive messages; the summon shortcut, overlay, tray and startup options; full autonomous mode (admin key); the Google account connect flow.

The core also has a listening look and takes an audio level, ready for when talking to Jarvis from the app is built. The sidebar still has a Voice entry that is not ready. In Settings, the choice between processing your voice on this computer or on the server is shown but disabled until talking to Jarvis from the app is built.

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

## Presence and animation

The core is drawn on a canvas with a single animation loop. It slows down when nothing is happening, stops when the window is hidden or has been out of focus for 30 seconds, and lowers its frame rate by itself if frames start arriving late. In Settings, under Appearance, "Core animation" can be Full, Reduced (slower, fewer particles, lower frame rate) or Off (a still core). Your system's reduced-motion setting, or visual effects set to Off, always show a still core, and Lite visual effects (the default on Linux) cap it at Reduced. "Show frame rate on Presence" adds a small readout under the core.

## Summon shortcut, overlay and tray

The summon shortcut works while Jarvis is running in the background, including when its window is hidden. Press it to open the overlay on the monitor where your cursor is, and press it again to hide the overlay. The overlay remembers where you moved it on each monitor. It opens ready to type: Enter sends to your current chat (the one last open in the main window), and "New" starts a fresh chat first. A pending approval appears in the overlay and takes keyboard focus, so A approves and D denies.

In Settings, under "Summon and tray", you can:

- Change the shortcut. Press the new combination and the app tells you right away if it clashes with something (for example Alt+Tab is refused, Ctrl+Space only gets a warning) or if another app already holds it. Reset puts back Ctrl+Alt+Space.
- Choose whether the overlay hides when you click away.
- Keep Jarvis running in the tray when you close the window, and start minimized to the tray. Both need a working tray and are switched off when your desktop has none.
- Launch Jarvis at login.
- Pause notifications. The same switch is in the tray menu.

The tray icon is cyan when Jarvis is ready, blue while it works, orange when it is waiting for your approval, amber while connecting and grey when offline. Clicking it opens the main window.

### How the shortcut is delivered

| Platform | How |
| --- | --- |
| Windows, macOS | The system's global shortcut service. |
| Linux, input devices readable | Read straight from the keyboards in `/dev/input` (evdev). Works on X11 and Wayland, and also reports when the keys are released. |
| Linux, X11, input devices not readable | The X11 shortcut service. |
| Linux, Wayland, input devices not readable | Off. Settings shows the fix below. |

Jarvis only listens for the one combination you chose. It never grabs the keyboard, records other keys or changes what the keys do.

### Linux: letting Jarvis read the keyboards

Wayland does not let apps register global shortcuts, so on Linux Jarvis reads key events from `/dev/input/event*`. That needs your user to be in the `input` group. If it is not, Settings shows this fix with a copy button for each line:

```bash
sudo usermod -aG input "$USER"
echo 'KERNEL=="event*", SUBSYSTEM=="input", GROUP="input", MODE="0660"' | sudo tee /etc/udev/rules.d/70-jarvis-input.rules
sudo udevadm control --reload-rules && sudo udevadm trigger
```

Then log out and back in (group changes only apply to new sessions) and reopen Jarvis. Most distributions already give the `input` group read access, so the first line is usually all it takes; the rule is there for the ones that do not. The `input` group can read every keyboard on the machine, so add only users you trust. On X11 the shortcut keeps working through the fallback in the meantime. When the shortcut is off or on the fallback, Settings says so.

The tray needs a status notifier on Linux. GNOME needs the AppIndicator extension. Without a tray the close-to-tray and start-minimized options stay off so the window can never get lost.

## Shortcuts

| Shortcut | Action |
| --- | --- |
| Ctrl+Alt+Space (changeable) | Show or hide the overlay from anywhere |
| Esc | Hide the overlay |
| Ctrl/Cmd+N | New chat |
| Ctrl/Cmd+K | Search chats |
| Ctrl/Cmd+Shift+P | Open or leave Presence |
| A / D | Approve or deny a pending action (Presence) |
| Esc | Stop a running reply (in the main window) |
| Ctrl/Cmd+Shift+Backspace | Delete the current chat |

## Layout

- `src/desktop/src`: React app (`screens`, `components`, `state` stores, `lib`).
- `src/desktop/src-tauri`: Rust side (`connection`, `keychain`, `attachments`, `commands`, plus `hotkey`, `input`, `service`, `overlay`, `tray`, `settings` and `fanout` for the shortcut, overlay and tray) and its tests.
- `src/desktop/e2e`: harness that runs the app's tests against a real backend.

Tests and checks are in [testing](testing.md). Security notes for the IPC layer are in [security notes](security-notes.md).

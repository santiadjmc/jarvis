# Desktop app

The desktop app lives in `src/desktop`. It is built with Tauri 2, React and TypeScript, with a Rust side for networking and secrets, and runs on Windows, macOS and Linux. Flutter is the [mobile client](mobile.md).

## What works today

- **Home**: a daily overview with what is coming up (calendar events and scheduled tasks for the next two days), proactive messages from Jarvis, recent chats and server status.
- **Presence**: a full-window view built around an animated core that reflects what Jarvis is doing: idle, thinking, replying, using a tool, waiting for your approval, an error, or offline. Next to it you see the connection, the reply as it streams, running tools and subagents, a pending approval you can approve or deny (also with A and D), the latest proactive message, a quick input that sends to the current chat, and the clock. Open it from the sidebar or with Ctrl/Cmd+Shift+P.
- **Summon overlay**: a small always-on-top window you open from anywhere with a global shortcut (Ctrl+Alt+Space by default). Type a message to your current chat or start a new one, watch the reply stream in, and approve or deny a pending action without leaving what you were doing. Esc or clicking away hides it.
- **System tray**: an icon that shows whether Jarvis is connected, working or waiting for you, and whether it is allowed to act on its own, with a menu to open the app, summon the overlay, open Presence or Settings, pause notifications, go back to Ask and quit.
- **Chat** with streaming markdown and code highlighting, tool approvals, file and image attachments, saved chats with a history sidebar and search, and a speaker button to hear a reply when the server has a speech engine.
- **Subagents**: active runs with live progress and a cancel button, plus run history.
- **Models**: providers with health and a connection test, the models behind them, and the fast, deep, subagent and embedding roles (editable with the admin key).
- **Memory**: stats, search, browse and delete what Jarvis remembers; export all chats to a file or delete them all. Both ask for confirmation first.
- **Settings**: server address, the "Allow insecure LAN" switch and key re-entry; appearance; system notifications for proactive messages; the summon shortcut, overlay, tray and startup options; the autonomy level (Ask, Auto-approve or Full, raising it needs the admin key); the Google account connect flow; and About, with the version, update check and release notes.

- **Voice**: talk to Jarvis from the app with a wake word ("Hey Jarvis" by default), push to talk, or both. See [Voice](#voice).
- **Widgets**: small glanceable tiles (what is next, weather, status, voice, the latest message from Jarvis) in an optional always-on-top window and as a strip on Home and Presence. See [Widgets](#widgets).
- **Briefings**: a morning briefing and an optional evening wrap-up at the times you choose, as a notification and a card, optionally read aloud. See [Briefings](#briefings).

Adding or editing providers and API keys is done with the [CLI](cli.md), not in the app, so keys never pass through it. The Models screen shows the command to use.

The memory, stats and schedule views need a server that has the `data_stats`, `memories_list`, `memory_delete` and `agenda_get` messages; the weather widget and the weather line in briefings need `weather_get`. Stats, memories and delete need the admin key; the schedule needs history access. Against an older server the app says so instead of failing.

## Install

Download the installer for your system from the [releases page](https://github.com/santiadjmc/jarvis/releases). Step by step instructions, including the one-time prompt unsigned builds trigger on Windows and macOS, are in [setup](setup.md#desktop-app).

| System | Files |
| --- | --- |
| Windows | `Jarvis_<version>_x64-setup.exe` (installer for the current user), `Jarvis_<version>_x64_en-US.msi` |
| macOS | `Jarvis_<version>_aarch64.dmg` for Apple silicon, `Jarvis_<version>_x64.dmg` for Intel |
| Linux | `Jarvis_<version>_amd64.AppImage`, `Jarvis_<version>_amd64.deb`, `Jarvis-<version>-1.x86_64.rpm` |

## Requirements for building from source

- Node.js 22.19 or newer.
- A stable [Rust toolchain](https://rustup.rs).
- On Debian and Ubuntu, the Tauri build libraries:

```bash
sudo apt install build-essential curl wget file libwebkit2gtk-4.1-dev libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev libasound2-dev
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

The tray icon is cyan when Jarvis is ready, blue while it works, orange when it is waiting for your approval, amber while connecting and grey when offline. A small amber dot in the corner means Auto-approve is on, and a larger red dot means Full autonomy; the tooltip names the level too. Clicking the icon opens the main window.

## Autonomy

Settings, under Safety, has a three-way control for how freely Jarvis acts. The level lives on the server and applies to every connected device; see [configuration](configuration.md#autonomy).

- **Ask** (the default): Jarvis asks before risky actions like shell commands and file writes.
- **Auto-approve**: tool calls run without asking. The file, secret and private-network protections stay on.
- **Full**: nothing asks, and those protections are lifted as well.

Raising the level always asks for confirmation. Full gets a stronger one that spells out the lifted limits and the risk that a prompt injection (instructions hidden in a web page, file or email) could make Jarvis act without asking you, and you have to tick a box to continue. Lowering is never confirmed: it takes one click on Ask, on the level badge in Presence or the overlay, the tray item **Autonomy: back to Ask**, or Ctrl/Cmd+Shift+A.

The current level shows in the Status widget, on Home, in Presence, in the overlay header and in the tray icon and tooltip, and follows changes made from the CLI or another device straight away. Only the admin key can raise the level. With any other key the control is read-only (the server still lets any key go back to Ask), and the admin key itself never reaches the web view.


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

The `.deb` and `.rpm` packages put the same rule at `/usr/share/doc/jarvis/70-jarvis-input.rules` but do not enable it and never change your groups. To use it, copy it to `/etc/udev/rules.d/`, add yourself to the `input` group and reload udev as above.

The tray needs a status notifier on Linux. GNOME needs the AppIndicator extension. Without a tray the close-to-tray and start-minimized options stay off so the window can never get lost.


## Control Center and kill switch

The Control sidebar entry shows what Jarvis may do on this computer: the kill switch, its shortcut, the control sessions the server reports for this device, and the latest entries of the device audit log with a badge that says whether the hash chain still verifies.

The kill switch works without the server. Press Ctrl+Alt+Shift+Escape (change it in the Control Center), use **Stop device control** in the tray menu, or click **Stop everything now**. Whatever Jarvis is doing on this computer is cancelled, new actions are refused, and it stays that way across restarts until you choose **Resume**. A `jarvis control off` on the server stops the device the same way. The shortcut uses the same input-device listener as the summon shortcut on Linux and the system shortcut service elsewhere.

Every action is written to a hash-chained log in the app data folder (`control/audit-<device>.jsonl`) before it is reported, with secrets and typed or file contents left out, and synced to the server. `jarvis audit verify --file <path>` checks a copy of it. See [device control](device-control.md).

## Computer control

On Linux the desktop app lets Jarvis handle a few everyday things on your computer. The app tells the server which of these it can do when it connects, and the server only offers them to the assistant while the app is online. Approvals follow your autonomy level like any other action on a device.

| Tool | What it does | Asks first |
| --- | --- | --- |
| `pc_media` | List players, show what is playing, play, pause, next, previous, stop, seek (any MPRIS player) | No |
| `pc_volume` | Get, set or change the speaker volume, mute and unmute (`wpctl` or `pactl`) | No |
| `pc_lock_screen` | Lock the screen | Yes |
| `pc_windows` | List windows, focus, minimize, maximize, restore, close (KDE Plasma only) | Yes |
| `pc_launch` | Open an app by name, a web or mail link, or a file or folder | Yes |
| `pc_notify` | Show a desktop notification | Yes |

Reading your existing notifications is not possible, so there is no tool for it. On Windows and macOS these tools are not offered yet. If you have several windows of the same app, `pc_windows` asks for the window id instead of guessing. You can switch individual tools off with `JARVIS_DEVICE_TOOLS` on the server.

## Voice

Settings has a Voice section. Wake word and push to talk are independent switches, so you can use either, both or neither.

- **Where voice is processed**: "This computer" runs the wake word, speech to text and the voices locally. "Server" sends your speech to your Jarvis server for transcription and plays the voices the server streams back, which keeps the load off this computer. The Server option needs a speech engine on the server (`STT_*` and `TTS_*` in [configuration](configuration.md)); the engine and voice lists come from the server, with cloud engines marked as such. The wake word is always detected on this computer.
- **Wake word**: a small local keyword model (sherpa-onnx, no account or licence key). Type any English phrase and set the sensitivity. Nothing is recorded or sent anywhere until the phrase is heard; then the overlay opens in listening mode, shows live text and sends when you stop talking. Say it again while Jarvis is speaking to interrupt it.
- **Push to talk**: tap the summon shortcut to toggle the overlay as before, or hold it (about a third of a second) to talk and release to send. You can also set a separate talk shortcut, off by default.
- **Speech to text** (this computer): Zipformer English (streaming, live partial text), Whisper tiny and base. **Voices** (this computer): Piper Lessac, Ryan and Alan, and Kokoro (11 voices). Models are downloaded from the sherpa-onnx releases into the app data folder when you ask, with size and progress shown, and can be removed again. Every download is checked against a pinned size and SHA-256 checksum; a mismatch or an incomplete file is rejected and deleted, so nothing corrupt is ever unpacked. No model ships with the app.
- **Read replies aloud**: always, only after you asked by voice, or never. Starting a new request or a new voice turn stops the current speech.
- **Microphone**: pick the input and output device, watch the level meter and try "Say something" or "Play sample". Esc in the overlay cancels listening or speaking.

Privacy: the microphone is closed unless the wake word is on or you are holding to talk. A red dot in the title bar, the overlay and the tray icon shows whenever it is open, and "Pause listening" in the tray menu (or Settings) closes it. Recordings are not kept unless you turn on "Keep recordings", which saves each turn as a WAV file in the app data folder.

Microphone permission: macOS asks the first time and lists Jarvis under System Settings, Privacy & Security, Microphone; Windows needs "Let desktop apps access your microphone" in Privacy & security; on Linux the sound server decides. A blocked microphone is reported with the place to fix it.

## Widgets

Widgets are small tiles that stay out of the way. Pick them in Settings, under Widgets:

- **Up next**: your next event and tasks, with a countdown.
- **Weather**: current conditions, from your server (it uses the free wttr.in service, the same one Jarvis uses when you ask about the weather). Set a place under Widgets, or leave it empty to let the server guess from its address. Off by default.
- **Status**: connection, the fast model, running subagents and the autonomy level. Read only: nothing in a widget changes a setting.
- **Voice**: whether Jarvis is listening, transcribing or speaking, and whether the microphone is open.
- **Latest from Jarvis**: the newest proactive message.

They show up in two places. The **strip** sits on Home and Presence (switch it off with "Show widgets on Home and Presence"). The **widget window** is a frameless, transparent window you can keep on your desktop:

- Drag it by the thin bar at the top. Drop it within a short distance of a screen corner and it pins there; drop it anywhere else and it stays where you put it. Or choose one of eight edges and corners in Settings.
- It remembers where it was, per monitor, and picks the display you choose (the main display by default). If that display is unplugged it moves to the main one.
- "Keep it above other windows" and the opacity slider are in Settings. "Let clicks go through it" makes the window ignore the mouse; turn it off in Settings or from the tray menu ("Widgets click-through") to move or click it again.
- "Show widgets" in the tray menu opens and closes it. "Open it when Jarvis starts" brings it back at the next launch; without it the window is closed again after a restart.

The window only exists while it is shown, and nothing in it animates. It refreshes when something changes (a new event, a connection change, a voice state) plus a once-a-minute tick for countdowns and a five-minute refresh of the schedule.

## Briefings

A briefing is a short summary that Jarvis assembles from what the server already knows:

- **Morning**: what is left on today's calendar, tasks due or overdue, new results from Jarvis you have not seen, proactive messages that failed in the last day, and the weather.
- **Evening wrap-up**: tasks still open, what Jarvis finished today, new results and what tomorrow looks like.

Turn them on under Briefings and set the times. Each one arrives as a system notification (unless notifications are paused or switched off here) and as a card on Home, Presence and the overlay, and in the widget window. The card has **Snooze 15 min**, **Snooze 1 hour** and **Dismiss**; a snoozed briefing comes back with fresh data. **Brief me now** (on Home, in Settings and in the tray menu) gives you one on demand.

- **Quiet hours** (22:00 to 07:00 by default): a briefing that falls inside waits until quiet hours end, as long as that is the same day (a wrap-up that would land the next morning is skipped). Nothing is spoken or notified during quiet hours.
- **Read briefings aloud** uses the voice you chose under Voice, local or server. It is off by default. It stays silent if "Read replies aloud" is set to never, while you are talking to Jarvis or Jarvis is already speaking, during quiet hours, while notifications are paused, and when the voice you picked is not installed or the server has no speech engine.
- The clock runs on the Rust side and uses your computer's time zone, so a time such as 08:00 means 08:00 on your wall clock on both sides of a daylight saving change. A time that does not exist on the spring change day runs at the first minute after the gap; one that happens twice on the autumn day runs once, the first time.
- A briefing is delivered once per day. If the app starts up to 90 minutes late it still delivers the one it missed; later than that it waits for the next day. A briefing that is due while the server is unreachable is held until the connection is back and dropped after three hours.

The schedule, tasks and unread results come from the server's `agenda_get` and proactive messages; the weather comes from `weather_get`. Nothing is sent anywhere else.

## Alerts

Watchers on the server (see [awareness](architecture.md#awareness-and-alerts)) push alerts to the desktop app:

- **Notify** alerts show a toast, plus a system notification when the window is not focused.
- **Interrupt** alerts open the overlay with an Acknowledge, Snooze 15 min, Dismiss and Open card, read the alert aloud through the voice you chose under Voice, and stay until you act. They are spoken once on the best device and again on every device if you have not responded after a minute. Pausing notifications keeps them silent.
- The tray icon gets a badge and the tooltip and menu show how many notify or interrupt alerts are pending. **Alerts** in the tray menu opens Presence, and the alert list is also on Home and Presence.
- Acknowledging, snoozing or dismissing on any device (for example the phone) clears the toast, the overlay and the spoken line here within a moment.

The app reports its state to the server so alerts reach the right device: whether the window is focused and the operating system's idle time (from the Mutter idle monitor on GNOME, the last-input time on Windows and macOS; where it cannot be read the app counts as active), plus "do not disturb" when notifications are paused. Only those three values are sent, on change and once a minute while connected.

## Shortcuts

| Shortcut | Action |
| --- | --- |
| Ctrl+Alt+Space (changeable) | Show or hide the overlay from anywhere |
| Hold the summon shortcut | Talk, release to send (push to talk) |
| Esc | Hide the overlay, or cancel listening and speaking |
| Ctrl/Cmd+N | New chat |
| Ctrl/Cmd+K | Search chats |
| Ctrl/Cmd+Shift+P | Open or leave Presence |
| Ctrl/Cmd+Shift+A | Go back to Ask autonomy |
| A / D | Approve or deny a pending action (Presence) |
| Esc | Stop a running reply (in the main window) |
| Ctrl/Cmd+Shift+Backspace | Delete the current chat |

## Updates

Settings, under About, shows the version and a link to the release notes. Builds that were signed for auto-update also show **Check for updates**; when a newer version exists, Install and restart downloads it, verifies its signature and restarts Jarvis. Builds without an update key (a local build, a fork) hide the update controls and only offer the link. A `.deb` or `.rpm` install cannot replace itself, so there it points to the releases page; the AppImage, Windows and macOS builds update in place.

## Releasing

For the repository owner. Releases are built by `.github/workflows/release.yml`.

1. Pick the version and keep the three files that carry it in sync:

   ```bash
   npm run desktop:version 0.2.0
   ```

   This updates `package.json`, `package-lock.json`, `src-tauri/Cargo.toml`, `Cargo.lock` and `src-tauri/tauri.conf.json`. Run it without a version to print the current one. CI fails when the files disagree.
2. Commit the bump and merge it.
3. Tag the merge commit and push the tag:

   ```bash
   git tag v0.2.0 && git push origin v0.2.0
   ```

   The workflow refuses a tag that does not match the version in the files. It builds Windows, macOS (Apple silicon and Intel) and Linux, then creates a **draft** release with the installers and, when update signing is set up, `latest.json`.
4. Open the draft, write the release notes, and publish it. Publishing is what makes `latest.json` live for the updater.

You can also run the workflow by hand from the Actions tab (Run workflow). That builds every platform and attaches the installers to the run as workflow artifacts. It never creates a release.

### Secrets

Everything is optional. With none of them, the workflow still produces working but unsigned installers and builds without an updater.

| Secret | Turns on |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, `TAURI_UPDATER_PUBKEY` | Auto-update. Generate the pair with `npx tauri signer generate -w jarvis-updater.key` in `src/desktop`: the private key and its password go into the first two, the contents of the `.pub` file into `TAURI_UPDATER_PUBKEY`. Keep the private key safe; clients refuse updates signed by any other key. The private key without the public one fails the build on purpose. |
| `APPLE_CERTIFICATE` (base64 of a Developer ID Application `.p12`), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY` (for example `Developer ID Application: Name (TEAMID)`) | Signing the macOS app with the hardened runtime and the microphone entitlement |
| `APPLE_ID`, `APPLE_PASSWORD` (an app-specific password), `APPLE_TEAM_ID` | Notarizing the signed macOS app, so Gatekeeper opens it without a prompt |
| `WINDOWS_CERTIFICATE` (base64 of a code signing `.pfx`), `WINDOWS_CERTIFICATE_PASSWORD` | Signing the Windows installers, which reduces SmartScreen warnings |

Add them under Settings, Secrets and variables, Actions. The workflow only reads the ones that exist, and a run summary line says which of auto-update, signing and notarization were on.

## Layout

- `src/desktop/src`: React app (`screens`, `components`, `state` stores, `lib`).
- `src/desktop/src-tauri`: Rust side (`connection`, `keychain`, `attachments`, `commands`, plus `hotkey`, `input`, `service`, `overlay`, `tray`, `settings` and `fanout` for the shortcut, overlay and tray, and `voice` for capture, wake word, speech to text, voices and the server speech flow, `widgets` for the widget window, and `briefing` for the briefing clock) and its tests.
- `src/desktop/scripts`: the version bump and release configuration scripts.
- `src/desktop/e2e`: harness that runs the app's tests against a real backend.

Tests and checks are in [testing](testing.md). Security notes for the IPC layer are in [security notes](security-notes.md).

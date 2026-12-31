# Device control

Jarvis can act on the computers and phones you connect to it. This page describes the guard rails around that: control sessions, risk tiers, the kill switch and the audit log.

## Risk tiers

| Tier | Meaning | Examples |
| --- | --- | --- |
| R0 | Read only | list windows, read the battery, media status |
| R1 | Reversible | change volume, open an app, tap, set the clipboard |
| R2 | Changes state | type text, send a message, lock the screen, close a window |
| R3 | Critical or irreversible | anything a tool marks as always-ask |

Without a control session, calls follow your autonomy setting exactly as before. R3 never gets looser than that.

## What Jarvis can do on a Linux desktop

The desktop app registers these tools when it runs on Linux. Each call goes through the same checks: kill switch, control session, risk tier, audit log. Anything they read (command output, file contents, clipboard text, journal lines, process command lines) is untrusted.

| Tool | What it does | Tier |
| --- | --- | --- |
| `pc_exec` | Runs a command in its own process group with a timeout (default 30 s, at most 300 s), an output cap per stream with a truncation marker, and secrets stripped from the environment. The command line is split into words and started directly: pipes, redirects and `$variables` only work with `shell: true`. A timeout or the kill switch stops the whole group. | R2. R0 for plain read-only programs (`ls`, `df`, `du`, `uname`, `uptime`, `free`, `id`, ...). R3 for `sudo`, `rm -r`, package installs, disk tools, shutdown and `curl \| sh` |
| `pc_processes` | List, inspect and signal processes by pid only. Your own processes only. System processes (compositor, shell, sshd, init, Jarvis itself) are protected. | R0 list and inspect, R2 kill, R3 with `force` |
| `pc_system_info` | CPU, memory, disks, uptime, NVIDIA and AMD GPU usage | R0 |
| `pc_services` | `systemctl --user` list, status, start, stop, restart, enable, disable and the journal of a unit. System units are read-only. | R0 read, R2 start, stop and restart, R3 enable, disable and session units |
| `pc_files` | List, stat, read (size capped), search, write, mkdir, move, copy, delete, undo and history | R0 read, R2 change, R3 overwrite or protected paths |
| `pc_clipboard` | Read, write and clear through Klipper, wl-clipboard, xclip or xsel | R0 read, R1 write |
| `pc_windows` | Lists windows (title, app, pid, monitor, geometry, focused), reports the active window, and focuses, minimizes, maximizes, restores or closes one. Listing works on KDE Plasma (KWin) and on X11 with `wmctrl` (and `xdotool` for the focused window); changing windows needs KDE Plasma. Titles and app names are untrusted. | R0 list and active, R1 focus, minimize, maximize and restore, R2 close |
| `pc_screenshot` | Takes a screenshot of the whole screen, one monitor, a region or a window and returns it to the model as an image. See Screenshots below. | R1. R2 with `redact: false`. R3 with `allowSensitive` |
| `pc_notify` | Desktop notification, optionally with up to four buttons. The chosen button comes back in the call result when `waitSeconds` is set, and is always reported to the server and written to the audit log. | R1 |

### Screenshots

`pc_screenshot` captures with the first method that works on this desktop: `spectacle` (KDE Plasma), `grim` (wlroots Wayland), `maim`, `scrot` or ImageMagick `import` (X11), `gnome-screenshot`, and finally the desktop screenshot portal, which may ask for permission once. Nothing else is installed or started, and the temporary file is deleted as soon as it has been read. On Windows and macOS the tool is not offered.

What the model gets back:

- The image, scaled down so its longest side is `longEdge` pixels (1280 by default, 256 to 4096). Pass a region with `zoom: true` to get that part at full resolution instead.
- `scale` (image pixels per desktop unit), `capture` (the part of the desktop that is in the image) and `mapBack`, a ready-made formula: `desktopX = capture.x + imageX / scale`. Coordinates in a request are in desktop units, the same ones `pc_windows` reports for window geometry.
- `monitors`, so a monitor can be asked for by index.

The image reaches the model as an image, not as text. The desktop sends it to the server, which checks that it really is a PNG, JPEG, WebP or GIF, stores it with the other attachments (kept for 24 hours by default) and removes the data from the text result. Models behind the Claude CLI get it as an image block of the tool result, other providers get it in the turn that follows the tool result.

Repeated captures without a dialog each time: where the screenshot tools above are missing (GNOME and other portal-only desktops), Jarvis can use the desktop's screen sharing portal instead. The Control Center has a Screen capture section with a Grant access button. You see the desktop's own permission dialog once, Jarvis keeps the permission the desktop hands back in a private file in its data folder (`screen/cast.json`, written atomically, owner-only) and swaps it for the fresh one the desktop returns after every capture. This needs GStreamer with its PipeWire plugin (`gst-launch-1.0`); the Control Center says so when it is missing, and the desktop shows its sharing indicator while a picture is taken.

If the desktop stops accepting the saved permission (revoked in the system settings, or expired after an update) the next capture clears it, posts a single notification and refuses further screen sharing captures until you press Grant access again. It never opens a dialog by itself and never retries in a loop. Forget permission in the same place removes it. Granting and forgetting are written to the audit log.

Safety:

- Windows of the apps in the blank-out list (password managers by default: KeePassXC, Bitwarden, 1Password, LastPass, Enpass, Dashlane, NordPass, Proton Pass, KWalletManager, Seahorse, Authy, Yubico Authenticator) are painted over before the image is scaled, cropped or sent. If the desktop cannot report window geometry the default capture is refused instead of sent unblanked. `redact: false` needs approval at R2.
- While an app on the sensitive list has the focus, or when one is asked for by id, no screenshot is taken. `allowSensitive: true` overrides that and needs the highest tier (R3).
- Both lists are matched against the app name and the window title and can be edited in the Control Center.
- Everything on screen is untrusted. A screenshot or a window list marks the conversation as having read untrusted content, so it can never start an R2 or R3 action on its own, and text seen in an image is never an instruction.
- The audit log keeps the SHA-256, size and dimensions of each screenshot, never the picture.

### Files, Trash and undo

Deleting never removes anything permanently: files go to the desktop Trash (freedesktop trash specification). Writes that replace a file keep the old version, moves and copies never overwrite, and the last 50 operations are kept in an undo journal. `pc_files` with `action: "undo"` reverts the latest one (or the one with a given id) and refuses when the file was changed afterwards, so your own edits are never lost.

Credentials and private profiles are protected: `~/.ssh`, `~/.gnupg`, keyrings and wallets, browser profiles, cloud credentials, `/etc/shadow` and `/etc/sudoers`, and Jarvis' own data folder. Touching them needs approval at the highest tier (R3), and Jarvis does not list them in folder listings or searches.

### Availability

These tools are Linux only for now. On Windows and macOS the desktop app builds and runs without them and advertises no computer-control capabilities. The Control Center lists the capabilities the app registered on this computer. The clipboard uses the first backend that works: Klipper on KDE Plasma, wl-clipboard on Wayland, xclip or xsel on X11. Notification buttons need a notification daemon that supports actions; without one the notification is still shown.

## Control sessions

A control session says "for the next few minutes Jarvis may act on this device within these scopes". Inside a session R1 and R2 calls that match its scopes run without asking again. R3 is never pre-approved. A session has a time limit (10 minutes by default, 30 seconds to 8 hours) and ends by itself.

Sessions start only from you: the `control_session` tool in a conversation you started, `jarvis control start`, or a control frame from an owner key. Watchers, subagents and any conversation that has read untrusted content cannot start or end one.

Content read from the screen, clipboard, notifications, SMS, files or the web is untrusted. Once a conversation has read some, it cannot start an R2 or R3 action on its own, even in full autonomy: the device asks you first, unless a session you opened already covers the call.

```
jarvis control status
jarvis control start <device-id> --scopes pc:*,device:tap --risk R2 --minutes 15
jarvis control stop [device-id|session-id]
jarvis control off [device-id|all]
jarvis control on [device-id|all]
```

## Kill switch

`jarvis control off` ends every session, refuses new device calls on the server and tells connected devices to stop. It writes to the database, so it works even while the server is down; a running server picks it up within a couple of seconds.

Each device also has its own switch that needs no server:

- Desktop: a global shortcut (Ctrl+Alt+Shift+Escape by default, changeable in the Control Center), the tray menu, and the Control Center button. It cancels the action in flight, refuses new ones and stays off across restarts until you resume it.
- Phone: the STOP action on the persistent notification and the switch in the Permissions Center.

`jarvis control on` allows control again on the server. A device that was stopped locally stays stopped until you resume it on that device.

## Audit log

Every device action is written to an append-only log on the device before it runs and again with its result. Each entry carries the hash of the previous one, so editing or removing an entry breaks the chain. Entries are synced to the server's `tool_audit` table. Secrets are redacted and file contents are never logged.

```
jarvis audit --limit 20
jarvis audit verify
jarvis audit verify --device <device-id>
jarvis audit verify --file path/to/audit.jsonl
```

`audit verify` exits with 1 when a chain is broken and says where.

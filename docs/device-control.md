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
| `pc_notify` | Desktop notification, optionally with up to four buttons. The chosen button comes back in the call result when `waitSeconds` is set, and is always reported to the server and written to the audit log. | R1 |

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

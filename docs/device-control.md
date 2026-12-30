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

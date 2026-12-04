# Flutter client UX audit

Audited against `main` (b2a2c46) by reading all of `lib/ui`, `lib/chat` and the voice/connection controllers, and by rendering the screens in widget tests (`test/screenshots_test.dart`, before/after images in `docs/screenshots/`). A Linux desktop run was not possible on the audit host (no display); screenshots come from Flutter's test renderer with the bundled fonts.

## Findings (before) and what changed

| Area | Finding | Resolution |
|---|---|---|
| Structure | `chat_screen.dart` was 849 lines with ~15 private widgets. | Split into `lib/ui/chat/*` (bubbles, tool card, composer, markdown, connection, empty state); the screen is a thin shell. |
| Tokens | Spacing, radii, text sizes, and danger/warn surface colours were literals scattered through widgets; dialog/snackbar/sheet styling was default Material. | `JarvisSpace`, `JarvisRadius`, `JarvisSurface`, `JarvisText` in the theme; snackbar/sheet/dialog/tooltip/focus themes added. |
| Markdown | Code blocks had no copy action or language label and overflowed; links did nothing; tables unstyled. | `JarvisMarkdown`: fenced code split out into `CodeBlock` (language, copy, horizontal scroll, works while streaming/unclosed); links open via `url_launcher` (http/https/mailto only); table/blockquote/heading styles. |
| Messages | No timestamps, no grouping, long user messages could fill the screen; only an icon to read aloud. | Timestamps (stored as `createdAt`, backwards compatible), time dividers (day change / 30 min gap), tighter spacing inside a run, "Show more" for long user messages, copy + read-aloud on replies, streaming cursor. |
| Errors | Errors had no recovery path. | Retry button on the latest failed message (`ChatController.retryLast`, resends the last user message); error banner is announced. |
| Scrolling | Opened at the top of a long history; no way back after scrolling up. | Lands on the latest message; "Jump to latest" button. |
| Connection | App bar only showed CONNECTING/RECONNECTING or latency; offline looked identical to connected-with-no-latency; send failed with a transient error. | `ConnectionBadge` for all four states (OFFLINE included), banner with Reconnect, composer hint + disabled send while offline. |
| Composer | Enter handling OK on desktop; send button 40px; no offline state. | 48px targets, multiline up to 6 lines, Shift+Enter newline, Enter sends (hardware keyboard), phone keyboard inserts newline. |
| Voice | State was only a mic colour; speaking was an unlabeled icon. | `VoiceStatusLine`: Listening / Transcribing / Speaking with a Stop action; mic disabled while transcribing. |
| Tool cards | Approval params shown fully, but buttons were small (~30px); result expansion not discoverable. | 44px Allow/Deny, semantic labels, expandable result/params. |
| Setup | Only "empty" validation; scheme/port/space mistakes surfaced as a connection failure. | `checkServerAddress` (pure, tested) with inline errors, helper text, show/hide API key, Enter on last field connects. |
| Settings | One long flat list, key + status plain text. | Sections (Connection, Models, Voice, Safety, Integrations, Session), pinned header/Save, validated server field. The **Models** section is the reserved place for the upcoming model/provider pickers. |
| A11y | Few semantics; sub-40px targets; `inkFaint` (below 4.5:1) used for readable text. | Semantics labels/live regions for status, errors, messages, tool cards; 48px tap targets; readable text moved to `inkMuted`; reduced-motion respected for the streaming cursor. |
| Responsive | Bubbles stretched across wide desktop windows; bottom sheet full-width. | Conversation and composer centred at 760px max; sheet max width 640px. |

## Not done / follow-ups

- Light theme: the HUD palette is dark-only by design; tokens are now centralised so a light variant is a theme-level change.
- Attachments: not supported by the protocol, so no affordance was added.
- Material deprecation infos (`package:flutter/material.dart`) are pre-existing and left as-is in new files for consistency.
- Real-device checks (screen reader, text scaling on Android, desktop focus order) still need a manual pass.

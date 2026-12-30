# Mobile app (Flutter)

The Flutter client in `src/app` is the mobile client. It opens on a Home screen and has chat with history, image and file attachments, autonomy levels, memory and data tools, morning and evening briefings, voice input, settings, setup and the device-side tools the server can call (SMS, calls, contacts, location, notifications, clipboard, app launching and accessibility actions, gated by capability). It is Android only; for desktop, use the [Tauri app](desktop.md).

## Requirements

Flutter (stable channel, Dart SDK 3.13.2 or newer, as set by `environment.sdk` in `src/app/pubspec.yaml`) and an Android SDK supported by the current Flutter stable.

## Run

```bash
cd src/app
flutter pub get
flutter run
```

In the app, enter the server address shown in the server log (for example `192.168.1.20:3000`) and the API key (your `JARVIS_MASTER_KEY`).

The client uses encrypted `wss://` by default, but the stock server only speaks plain HTTP. For a server on your own LAN, turn on **Insecure LAN (ws://)** in the app settings; otherwise put the server behind a TLS reverse proxy and enter its `https://` address. Installs from before this setting existed are switched to Insecure LAN automatically if their saved address had no scheme or used `ws://`.

## Install the APK

Each release carries two APKs on the [releases page](https://github.com/santiadjmc/jarvis/releases): `jarvis-<version>-arm64-v8a.apk` for almost every phone made in the last several years, and `jarvis-<version>-universal.apk` if you are not sure or have an older 32-bit or x86 device. To install one, download it on the phone, open it and allow your browser or file manager to install unknown apps when Android asks. Android 7.0 or newer is needed.

An APK whose name ends in `-debug-signed` was built without a release key. It installs and runs the same, but Android treats each such build as coming from a different publisher than your signed ones, so to move between signed and debug-signed builds you have to uninstall first, which clears the app's data. Sign your own releases once and keep updating over them.

Settings, About shows the app version, the server version (when the server reports it) and the open-source licenses.

### Signing secrets

The release workflow signs the APK only when all four repository secrets exist. Without them it still builds, signed with the debug key and named accordingly. Add them under Settings, Secrets and variables, Actions.

| Secret | Value |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | The keystore file, base64 encoded |
| `ANDROID_KEYSTORE_PASSWORD` | The keystore password |
| `ANDROID_KEY_ALIAS` | The alias of the key inside it |
| `ANDROID_KEY_PASSWORD` | The key password |

Create a keystore once and keep it somewhere safe, since an app can only be updated by an APK signed with the same key:

```bash
keytool -genkeypair -v -keystore jarvis-release.jks -alias jarvis -keyalg RSA -keysize 4096 -validity 10000
base64 -w0 jarvis-release.jks
```

The output of the second command goes into `ANDROID_KEYSTORE_BASE64`. For a local signed build, put `storeFile`, `storePassword`, `keyAlias` and `keyPassword` in `src/app/android/key.properties` (git ignores it) and run `flutter build apk --release`.

Release builds are shrunk with R8. The rules in `src/app/android/app/proguard-rules.pro` keep the notification, secure storage, speech, audio and picker plugins intact, in particular the classes the notification plugin serializes when it schedules a briefing. After every release build, `src/app/tool/verify_release_apk.sh <apk> [mapping.txt]` checks the version, permissions, that the notification receivers survived shrinking and that none of the notification plugin's classes or fields were renamed.

## Chats and history

The menu button in the app bar opens the list of your conversations, newest first. It loads in pages as you scroll, and works with any server that has the chat history API.

- **Open** a chat to load its latest messages; scroll up to load older ones. The model you picked for that chat comes back with it.
- **Search** filters by title and content on the server.
- **Rename** or **delete** from the options button on a chat (or a long press). Deleting asks for confirmation and removes the chat for every device that uses the same API key.
- **New chat** starts an empty conversation. Opening another chat or starting a new one while Jarvis is still answering stops that reply first.
- Chats started or renamed on another device with the same key show up in the list without a refresh.
- **Jarvis** is a pinned chat at the top that collects the results of scheduled tasks. Its unread count shows on the list and as a dot on the menu button, and is only cleared once you have the chat open, scrolled to the latest message, with the app in the foreground.

The phone no longer keeps its own copy of the conversation beyond the open chat id and model; the server history is the source of truth.

## Attachments

The paperclip in the message box attaches photos (camera or photo library) and files. Attached items appear as chips above the input with a spinner while they upload, a retry button if the upload fails, and a remove button. A message can have up to 8 attachments, and a photo or file alone is enough to send.

- Images: PNG, JPEG, WebP and GIF. Photos from the camera and library are downscaled on the phone first (long side 2560 px).
- Files: plain-text formats such as text, Markdown, JSON, CSV and source code, up to 256 KB each. Anything over 20 MB, empty, binary or of another type is rejected with a message saying why.
- Uploads go over HTTP to the server's `/api/attachments` endpoint with the same API key as the socket (`https://` follows the secure setting, `http://` the Insecure LAN setting). Message frames then carry only the returned references.
- If you attach an image and the chat's model cannot read images, the model chip warns you, the model picker greys out models without vision, and sending is held back until you pick another model or remove the image. If the model is chosen automatically the server decides, and a refusal shows on the message.
- Images in a conversation show inline and open full screen; text files open in a viewer with copy and save-to-device.

Sharing from other apps works too: pick **Jarvis** in the Android share sheet for an image, several images or text. Shared files are copied to the app cache, attached to the message box once the app is connected, and removed afterwards.

The attachment features ask for no extra Android permission. The camera uses the system camera app, the library uses the system photo picker and files use the system file picker.

## Autonomy

Settings has an **Autonomy** control with three levels, as on desktop:

| Level | What it does |
| --- | --- |
| Ask | Jarvis asks before risky actions such as shell commands and file writes. |
| Auto-approve | Tool calls run without asking. File, secret and private-network protections stay on. |
| Full | Nothing asks and those protections are lifted too. |

The current level shows as a badge in the chat app bar, in a different colour for Full. Tapping the badge drops straight back to Ask. Raising the level asks for confirmation; Full also needs a tick box acknowledging the lifted limits and the prompt-injection risk. Lowering takes one tap and no dialog. The level applies to every connected device, and changes made elsewhere appear live.

A key without admin rights can see the level and go back to Ask, but not raise it. Servers that only know the older on/off auto-approve setting still work: the control offers Ask and Auto-approve, and Full is unavailable until the server is updated.

## Permissions and control

Settings, under Safety, has **Permissions & control**. It has:

- A switch, **Let Jarvis act on this phone**. Turning it off is the phone's own kill switch: whatever Jarvis is doing on the phone is stopped, new device actions are refused, and it stays off across restarts until you turn it back on here. It works without the server, and `jarvis control off` on the server flips it too.
- The same stop on the connection notification: while Jarvis is connected in the background the notification has a **STOP** button. After a stop the notification says so and the button is gone.
- A list of capabilities with their state (screen reading and tapping, notifications, full-screen alerts, battery, location and the ones that only ask when first used). Each check is done at run time and falls back to "could not check", so the list adapts to the Android version and does not request anything new. On Android 13 and later it tells you when Android may hide the accessibility switch until restricted settings are allowed for the app.
- The control sessions the server reports for this phone and the latest entries of the on-device audit log, with a badge that says whether the log's hash chain still verifies.

Every device action the server asks for is written to a hash-chained log in the app's private storage (secrets and typed content left out) and synced to the server. See [device control](device-control.md).

## Home

The app opens on **Home**; the bottom bar switches between Home and Chat. Home shows:

- **Coming up**: events and tasks for the next two days, oldest first, with failed tasks marked. It refreshes every minute.
- **Weather** for the place set in the briefing settings, or the one the server detects.
- **From Jarvis**: the latest reminders and scheduled results. **Open** jumps to the Jarvis chat.
- **Recent chats**: the last five, tap one to open it, or start a new chat.
- **Status**: connection, the fast and deep models, running subagents, the autonomy level and whether a Google account is connected. Google is only known after the server reports it, so it reads "Not reported" until then.
- **Brief me now** and the briefing card (see below).

Against a server that predates the schedule or weather requests, those cards say the server needs an update instead of failing.

## Memory and data

**Memory & data** (a link at the bottom of Home) shows what the server stores and lets you manage it:

- Stats: memories, pinned and untrusted ones, chats, messages, tasks, events and database size.
- Memories, newest first, 30 at a time as you scroll. Search runs on the server, and **Pinned only** filters the list.
- Delete a memory with the bin icon. It asks first and removes the memory for every device that uses the key.
- **Export all chats** reads every chat with its full history and writes one JSON file into the app's storage, then opens the Android share sheet so you can save it to Downloads, Drive or send it on. Each export gets its own file name (a number is added if the name is taken), so an earlier export is never overwritten.
- **Delete all chats** removes every chat from the server, including the Jarvis chat. You have to type DELETE to confirm.

The memory requests need the admin key. With a key that is not an admin the memory section says so and stays empty, while exporting and deleting your chats still work. A server that does not know these requests yet gets an "update the Jarvis server" notice.

## Briefings

Briefings are a morning and an optional evening summary: your agenda, tasks, unread results from Jarvis, notable failures, the weather (morning only) and, in the evening, what got done and what tomorrow holds. Set them up under **Briefing settings** on Home (the sliders icon).

- Both are off by default. Turning one on is the only moment the app asks for the **Notifications** permission (Android 13 and up) and for **Alarms & reminders** (Android 12 and up). If notifications are refused the briefing still shows on Home; if exact alarms are refused the backup reminders may be a few minutes late.
- At the set time the app builds the briefing from the server, posts a notification and puts a card on Home. Tapping the notification opens Home. The card has **Snooze 15 min**, **Snooze 1 hour** and **Dismiss**. A snoozed briefing comes back and is rebuilt with fresh data.
- **Brief me now** builds one on demand without a notification.
- **Quiet hours** (22:00 to 07:00 by default) hold a briefing back until they end; nothing is notified or spoken during them. A briefing that would land after midnight inside quiet hours is skipped.
- Each briefing goes out once per day. If the app was not running or offline at the time, it is delivered when you open it again within 90 minutes; later than that it is skipped.
- **Read briefings aloud** is off by default. When on, the briefing is spoken with the phone's own Android text-to-speech voice, so nothing is sent to the server for it. It follows **Voice replies**, and is skipped in quiet hours or while Jarvis is speaking or listening.

Times follow the phone's time zone and daylight saving changes.

How it is kept running: the app builds each briefing itself, so the full briefing needs the app process, which the existing background connection keeps alive while Jarvis is connected. As a backup, one plain reminder per day is also scheduled with the system alarm manager for the next seven days. It survives a reboot (the notification plugin's boot receiver restores it) and is replaced by the full briefing when the app is running. Tapping a backup reminder opens the app and builds the briefing then. The background connection itself is not started at boot, so after a reboot the full briefing is only built once you open the app; if you do not open it for a week the reminders run out.

## Voice

Speech-to-text runs in the client: Android uses the platform recognizer (`speech_to_text`). The server does not need Whisper. Server-side engines are optional, see [configuration](configuration.md#voice-server-stt-and-tts).

## Checks

```bash
npm run analyze:app
npm run test:app
```

or `flutter analyze` and `flutter test` from `src/app`. One test starts a throwaway local Jarvis server (`src/backend/tests/mobileTestServer.ts`, seeded with memories, tasks and events and a stubbed weather service) and drives the real client against it: listing and opening chats, uploading an image and sending it, changing the autonomy level, memory stats, search, paging and deletion, the agenda, the weather and exporting chats. It needs `npm ci` at the repository root and is skipped without it. See also [src/app/README.md](../src/app/README.md).

## Android permissions

The Android client requests sensitive permissions (SMS, calls, contacts, location, accessibility) because device tools use them. Attachments and sharing need none of their own. Briefings use the notification permission, the exact alarm permission (`SCHEDULE_EXACT_ALARM`) and `RECEIVE_BOOT_COMPLETED` for restoring reminders after a reboot; the first two are only requested when you turn a briefing on. Review `src/app/android/app/src/main/AndroidManifest.xml` and disable capabilities you do not need.

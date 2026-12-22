# Mobile app (Flutter)

The Flutter client in `src/app` is the mobile client. It has chat with history, image and file attachments, autonomy levels, voice input, settings, setup and the device-side tools the server can call (SMS, calls, contacts, location, notifications, clipboard, app launching and accessibility actions, gated by capability). It is Android only; for desktop, use the [Tauri app](desktop.md).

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

## Voice

Speech-to-text runs in the client: Android uses the platform recognizer (`speech_to_text`). The server does not need Whisper. Server-side engines are optional, see [configuration](configuration.md#voice-server-stt-and-tts).

## Checks

```bash
npm run analyze:app
npm run test:app
```

or `flutter analyze` and `flutter test` from `src/app`. One test starts a throwaway local Jarvis server (`src/backend/tests/mobileTestServer.ts`) and drives the real client against it: listing and opening chats, uploading an image and sending it, and changing the autonomy level. It needs `npm ci` at the repository root and is skipped without it. See also [src/app/README.md](../src/app/README.md).

## Android permissions

The Android client requests sensitive permissions (SMS, calls, contacts, location, accessibility) because device tools use them. Attachments and sharing need none of their own. Review `src/app/android/app/src/main/AndroidManifest.xml` and disable capabilities you do not need.

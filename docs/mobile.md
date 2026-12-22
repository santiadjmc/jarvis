# Mobile app (Flutter)

The Flutter client in `src/app` is the mobile client. It has chat, voice input, settings, setup and the device-side tools the server can call (SMS, calls, contacts, location, notifications, clipboard, app launching and accessibility actions, gated by capability). It is Android only; for desktop, use the [Tauri app](desktop.md).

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

## Voice

Speech-to-text runs in the client: Android uses the platform recognizer (`speech_to_text`). The server does not need Whisper. Server-side engines are optional, see [configuration](configuration.md#voice-server-stt-and-tts).

## Checks

```bash
npm run analyze:app
npm run test:app
```

or `flutter analyze` and `flutter test` from `src/app`. See also [src/app/README.md](../src/app/README.md).

## Android permissions

The Android client requests sensitive permissions (SMS, calls, contacts, location, accessibility) because device tools use them. Review `src/app/android/app/src/main/AndroidManifest.xml` and disable capabilities you do not need.

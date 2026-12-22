# Jarvis Flutter client

The Android client for [Jarvis](../../README.md), a local-first AI assistant, built with Flutter. The desktop client is the Tauri app in [`src/desktop`](../desktop). It provides chat with history and attachments, autonomy levels, voice input, settings, setup, and the device-side tools that the server can invoke.

## Run

```bash
flutter pub get
flutter run
```

The app needs a running Jarvis server. On first launch, enter the server address printed by the server (for example `http://192.168.1.20:3000`) and the API key.

Use an Android SDK supported by the current Flutter stable channel, and a connected device or emulator.

## Checks

```bash
flutter analyze
flutter test
```

## Structure

- `lib/autonomy` — the autonomy level and who may change it.
- `lib/chat` — chat, history, drafts with attachments, and unread state.
- `lib/core` — shared configuration and utilities.
- `lib/protocol` — WebSocket message types.
- `lib/services` — WebSocket, voice, device tools, automation, and background services.
- `lib/ui` — screens and the HUD theme (`theme/` holds colour, spacing, radius and type tokens); `lib/ui/chat` holds the chat widgets.

## License

AGPL-3.0-only. See the repository [LICENSE](../../LICENSE).

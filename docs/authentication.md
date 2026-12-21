# Authentication

- Jarvis is a private, single-owner assistant: there is one shared admin key. `JARVIS_MASTER_KEY` in `.env` is loaded at startup, and it is the key you enter in the app on every device. It is kept only as a SHA-256 hash in memory and compared in constant time. There are no per-device keys or pairing; rotate the key with `jarvis config set JARVIS_MASTER_KEY --generate` and restart.
- If `JARVIS_MASTER_KEY` still has the placeholder value from `.env.example`, the server logs an error and refuses to load it, so no client can connect until you set a real secret. Keys shorter than 32 characters log a warning.
- WebSocket clients connect to `/ws` and send the key as an `Authorization: Bearer <key>` header on the upgrade request, or as a `jarvis.bearer.<key>` subprotocol next to `jarvis.v1` for clients that cannot set headers (browsers and webviews). Keys in the URL query (`?key=`) are rejected with an "outdated client" message.
- The app connects over `wss://` by default. Use **Insecure LAN (ws://)** only on a network you trust, or terminate TLS at a reverse proxy.
- Browser origins are checked for both the HTTP API and the WebSocket: `localhost`, `127.0.0.1`, `[::1]` on any port and the Tauri webview origins are always allowed, and `CORS_ORIGINS` adds more (`*` allows any origin).
- Each connection is rate limited (`JARVIS_WS_RATE_PER_SEC`, `JARVIS_WS_RATE_BURST`): frames over the limit get a `RATE_LIMITED` error with a retry hint, a sustained flood closes the socket with code 4008, and `JARVIS_WS_MAX_TURNS` caps the chat turns one connection may have running or queued (`TOO_MANY_TURNS`).
- Never commit your real `.env`.

The variables mentioned here (`CORS_ORIGINS`, `JARVIS_WS_*`, `TRUST_PROXY`) are listed in [configuration](configuration.md). Reverse proxy and deployment advice is in [security notes](security-notes.md).

# Tests and checks

CI (`.github/workflows/ci.yml`) runs the same commands listed here, on every pull request and on pushes to `main`.

## Backend

```bash
npm run typecheck
npm test
```

Backend tests use Node's built-in test runner through `tsx` (`src/backend/tests/*.test.ts`) and cover security, egress and provenance guards, the conversation queue, idempotency, wiring, and regressions. They don't need a model or network. `claudeCliReal.test.ts` also drives the installed `claude` binary against a local stand-in for the Anthropic API (set `CLAUDE_REAL_BINARY` to point at a non-default install); it is skipped when no `claude` binary is found.

## Desktop app

```bash
npm run desktop:test
```

That runs, in `src/desktop`: `npm run typecheck`, `npm run lint`, `npm run test` (Vitest) and `npm run test:rust` (`cargo test`). CI also runs `npm run format:check`, `cargo fmt --check`, `npm run clippy` and a debug `tauri build`, so run those too before a pull request that touches the desktop app.

The Rust tests in `src/desktop/src-tauri/tests` include an end-to-end test that starts the real backend. It is skipped when the backend dependencies are not installed (run `npm ci` in the repo root), unless `JARVIS_DESKTOP_E2E` is set (CI sets it), in which case it must run.

## Flutter app

```bash
npm run analyze:app
npm run test:app
```

or `flutter analyze` and `flutter test` from `src/app`. CI runs `flutter analyze --no-fatal-infos`.

## End-to-end scripts

Manual scripts against a running server, in `tool/` (`src/app/tool` has Dart equivalents). They connect over plain `ws://` by default; set `JARVIS_WS_SCHEME=wss` to reach a server behind TLS, and add `JARVIS_WS_INSECURE_TLS=1` only if its certificate is self-signed.

| Variable | Default | Purpose |
| --- | --- | --- |
| `JARVIS_API_KEY` | *(required)* | API key used by the `tool/e2e_*.js` scripts. |
| `JARVIS_WS_SCHEME` | `ws` | WebSocket scheme used by the `tool/e2e_*.js` scripts: `ws` or `wss` (for a server behind a TLS reverse proxy). |
| `JARVIS_WS_INSECURE_TLS` | `0` | Set to `1` to let the `tool/e2e_*.js` scripts accept a self-signed or otherwise untrusted certificate over `wss`. |

```bash
JARVIS_API_KEY=<key> node tool/e2e_ws.js 127.0.0.1:3000 "hello"
JARVIS_API_KEY=<key> node tool/e2e_tts.js 127.0.0.1:3000 "say something"
JARVIS_API_KEY=<key> node tool/e2e_device.js <host> <mode> <prompt>
JARVIS_API_KEY=<key> JARVIS_WS_SCHEME=wss node tool/e2e_ws.js jarvis.example.com "hello"
```

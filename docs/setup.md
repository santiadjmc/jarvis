# Setup

Detailed server setup. The short version is in the [README](../README.md#quick-start).

## Requirements

| Component | Needed for | Notes |
| --- | --- | --- |
| **Node.js 22.19+** | the server | `engines.node` is `>=22.19` (CI runs Node 24). |
| A model endpoint | chat | Any OpenAI-compatible `/v1` API. [Ollama](https://ollama.com/) is the path of least resistance. |
| An embedding model (for example `nomic-embed-text` on Ollama) | memory recall (optional) | Set it as the `embedding` role. Without one, memory search is keyword-only, and `jarvis doctor` and the startup log warn about it. |
| **Flutter** (stable, Dart SDK ≥ 3.13.2) | the mobile client | Set by `environment.sdk` in `src/app/pubspec.yaml`. |
| [Rust](https://rustup.rs) (stable) and the Tauri build libraries | the desktop app | See [desktop](desktop.md). |
| [SearXNG](https://docs.searxng.org/) with JSON output | `web_search` (optional) | Defaults to `http://127.0.0.1:8080`. |
| [Piper](https://github.com/rhasspy/piper) + a voice model | server TTS (optional) | Off unless `TTS_ENABLED=true`. |
| [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (optional npm dependency) | server STT and TTS | Off unless `STT_ENABLED` / `TTS_ENABLED` is set. Models are downloaded with `jarvis voice models download <name>`. |
| Chrome runtime libraries | `browser_*` tools (optional) | Puppeteer downloads Chromium; see [pptr.dev/troubleshooting](https://pptr.dev/troubleshooting). |
| Redis | caching (optional) | Falls back to an in-memory cache when unreachable. |


Speech-to-text on mobile runs in the client, see [mobile](mobile.md#voice). The server does not need Whisper.

## Server

```bash
git clone https://github.com/santiadjmc/jarvis.git
cd jarvis
npm install
npm run jarvis -- setup
```

The setup wizard creates `.env`, generates your master key (shown once; it's what you enter in the app), adds your first AI provider (Ollama, OpenAI-compatible, Anthropic or OpenAI), discovers and assigns models, and configures optional features. No hand-editing of `.env` needed. Later, `npm run jarvis` opens a menu for providers, models, settings, data and a `doctor` health check. See [the CLI guide](cli.md).

For local models with Ollama, pull what you want to use first, then pick it in the wizard (`jarvis models discover` lists what a provider offers). For example:

```bash
ollama pull llama3.2
ollama pull nomic-embed-text
```

Nothing is assumed: if you set no model, Jarvis has none until you assign one with `jarvis models roles --fast <provider/model>`.

Prefer to configure by hand? Copy `.env.example` to `.env` and see the [configuration reference](configuration.md).

Start it:

```bash
npm run dev            # tsx watch, restarts on file changes
npm start              # plain run
npm run start:managed  # under the built-in process manager (auto-restart, PM_* settings)
```

The server listens on `http://0.0.0.0:3000` by default. Check it with:

```bash
curl http://127.0.0.1:3000/health
```

Then connect a client: the [mobile app](mobile.md) or the [desktop app](desktop.md).

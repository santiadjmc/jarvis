<div align="center">

# 🤖 Jarvis

**A local-first AI assistant that actually lives on your hardware.**

Chat, voice, tools, memory, and device control, all wired to the model you choose.

[![CI](https://github.com/santiadjmc/jarvis/actions/workflows/ci.yml/badge.svg)](https://github.com/santiadjmc/jarvis/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![Node.js 22.19+](https://img.shields.io/badge/node-%3E%3D22.19-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

</div>

Jarvis is a self-hosted AI assistant. A TypeScript server talks to any OpenAI-compatible model endpoint (Ollama by default) and serves two clients over a WebSocket: a Tauri 2 + React desktop app for Windows, macOS and Linux, and a Flutter app for Android.

No hosted Jarvis service. No telemetry. No account. Just your machine, your model, and your data.

## Features

- **Bring your own model**: Ollama, LM Studio, vLLM, llama.cpp, OpenRouter, OpenAI or Anthropic, with a fast model for everyday chat and a deeper one for heavy work.
- **Streaming chat**: tool calling, cancellation, automatic context compaction, a per-conversation queue, local chat history, and image and file attachments.
- **A real toolbox**: files, shell, code search, web search, HTTP, Git, memory, scheduling, calendar, Gmail, Google Calendar, Drive, YouTube and a headless browser.
- **Memory, routines and subagents**: a local facts store with embedding recall, one-off and recurring tasks, and delegated subagents.
- **Device control**: SMS, calls, contacts, location, notifications and more through the mobile app, gated by capability.
- **Voice**: speech-to-text in the mobile client, plus optional server-side engines (sherpa-onnx, Piper, whisper.cpp, or your own OpenAI-compatible, Deepgram and ElevenLabs keys).
- **You stay in control**: risky tools ask for approval, tools can be allowlisted, network tools block private addresses by default, and prompt-injection guardrails limit what external content can make Jarvis do.

## Architecture

```text
┌──────────────────────────┐  WebSocket / JSON (Bearer key)  ┌──────────────────────────┐
│  Clients                 │ ◄──── wss:// or ws:// /ws ────► │  TypeScript server       │
│  Tauri + React (desktop) │                                 │  Express + ws            │
│  Flutter (Android)       │                                 │  AI orchestrator         │
└──────────────────────────┘                                 │  tools · memory · tasks  │
                                                             └────────────┬─────────────┘
                                                                          │
                                                          OpenAI-compatible HTTP API
                                                                          │
                                                              ┌───────────▼───────────┐
                                                              │ Ollama / LM Studio /  │
                                                              │ vLLM / OpenAI / ...   │
                                                              └───────────────────────┘
```

More in [docs/architecture.md](docs/architecture.md).

## Quick start

You need Node.js 22.19 or newer and a model endpoint ([Ollama](https://ollama.com/) is the easiest). The full requirements list is in [docs/setup.md](docs/setup.md).

### 1. Server

```bash
git clone https://github.com/santiadjmc/jarvis.git
cd jarvis
npm install
npm run jarvis -- setup
npm run dev
```

The setup wizard creates `.env`, generates your master key (shown once; it's what you enter in the clients), adds a provider and assigns models. The server listens on `http://0.0.0.0:3000` by default; check it with `curl http://127.0.0.1:3000/health`. `npm start` runs it plainly and `npm run start:managed` runs it under the [process manager](docs/process-manager.md).

### 2. Desktop app

You need Node.js, a stable [Rust toolchain](https://rustup.rs) and, on Debian and Ubuntu, the Tauri build libraries listed in [docs/desktop.md](docs/desktop.md).

```bash
cd src/desktop && npm ci && cd ../..
npm run desktop:dev
```

On first launch, enter the server address and your master key. The key goes to the system keychain and never reaches the web view. `npm run desktop:build` builds an installable bundle.

### 3. Android app

```bash
cd src/app
flutter pub get
flutter run
```

Enter the server address shown in the server log and your master key. For a server on your LAN without TLS, turn on **Insecure LAN (ws://)** in the app settings. Details in [docs/mobile.md](docs/mobile.md).

Then open the chat and ask something: "What's in my Downloads folder?" or "Remind me at 6pm to call Alex".

## Documentation

- [Docs index](docs/README.md)
- [Setup](docs/setup.md): requirements and server setup
- [Configuration](docs/configuration.md): every environment variable
- [CLI](docs/cli.md): the `jarvis` command
- [Authentication](docs/authentication.md)
- [Architecture](docs/architecture.md): how it fits together, and the toolbox
- [Desktop app](docs/desktop.md)
- [Mobile app](docs/mobile.md)
- [Process manager](docs/process-manager.md)
- [Testing](docs/testing.md)
- [Project layout](docs/project-layout.md)
- [Security notes](docs/security-notes.md)

## Contributing and security

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a PR, and follow the [Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md).

## License

Jarvis is licensed under the **GNU Affero General Public License v3.0 only** (`AGPL-3.0-only`). See [LICENSE](LICENSE). If you run a modified version as a network service, the AGPL requires you to make the corresponding source available to its users.

---

<div align="center">

**Created with ❤️ by [Santiago Morales](https://github.com/santiadjmc)**

</div>

# Project layout

```text
.
├── src/backend/            TypeScript server
│   ├── ai/                 orchestrator, model routing, conversation compaction
│   ├── agent/              memory, scheduler, calendar, Google, subagents, browser
│   ├── awareness/          watchers, source adapters, rule engine, alert manager and router
│   ├── auth/               the admin API key
│   ├── config/             config file, schema and .env helpers
│   ├── db/                 SQLite schema, migrations and repositories
│   ├── attachments/        image and file uploads
│   ├── managers/           logging and cache (Redis or in-memory)
│   ├── server/             Express (health, OAuth), CORS origins, WebSocket
│   ├── tools/              tool registry, approval/result brokers, implementations
│   ├── utils/              file, network, egress and provenance guards, platform helpers, housekeeping
│   ├── voice/              STT/TTS engines, sessions and model catalog
│   ├── tests/              backend tests
│   ├── index.ts            server entry point (npm start / npm run dev)
│   └── ProcessManager.ts   supervisor (npm run start:managed)
├── src/cli/                the `jarvis` configuration CLI (npm run jarvis)
├── src/shared/protocol/    WebSocket message schemas and the typed client
├── src/desktop/            Tauri 2 desktop app
│   ├── src/                React and TypeScript UI (screens, components, state, lib)
│   ├── src-tauri/          Rust side (connection, keychain, attachments, commands, tests)
│   └── e2e/                backend harness for the Rust end-to-end test
├── src/app/                Flutter Android client
│   ├── lib/chat/           chat state
│   ├── lib/core/           app config and settings migration
│   ├── lib/protocol/       WebSocket protocol types
│   ├── lib/services/       WebSocket, voice, device tools, automation, background
│   ├── lib/ui/             screens and theme
│   ├── test/               Flutter tests
│   └── tool/               Dart end-to-end scripts
├── tool/                   end-to-end scripts
├── docs/                   documentation
└── .github/                CI and community templates
```

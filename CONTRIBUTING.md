# Contributing to Jarvis

Thanks for taking the time to contribute. This document covers the development setup, the checks we run, and how pull requests work.

## Before you start

- Search existing issues and pull requests before opening a new one.
- For large changes, open an issue first so we can agree on the approach.
- Do not report security vulnerabilities in public issues. See [SECURITY.md](SECURITY.md).
- The [documentation](docs/README.md) explains how the pieces fit together; [project layout](docs/project-layout.md) is a good place to start.

## Development setup

### Backend

You need Node.js 22.19 or newer.

```bash
git clone https://github.com/santiadjmc/jarvis.git
cd jarvis
npm install
cp .env.example .env
```

Set `JARVIS_MASTER_KEY` to a long random secret (for example `npm run jarvis -- config set JARVIS_MASTER_KEY --generate`, or `openssl rand -hex 32`) and point `AI_BASE_URL` at your model endpoint in `.env`. You can also run `npm run jarvis -- setup` and let the wizard do it. A local Ollama instance is the simplest model option:

```bash
ollama pull llama3.2
ollama pull nomic-embed-text
npm run dev
```

All settings are documented in [docs/configuration.md](docs/configuration.md).

### Flutter Android app

Install Flutter (stable channel, Dart 3.13.2 or newer) and an Android SDK. The Flutter app targets Android only; desktop is the Tauri app below.

```bash
cd src/app
flutter pub get
flutter run
```

The app needs a running server. Use the LAN address printed by the server. See [docs/mobile.md](docs/mobile.md).

### Tauri desktop app

You need Node.js 22.19 or newer and a stable [Rust toolchain](https://rustup.rs). On Debian and Ubuntu, install the Tauri build libraries first:

```bash
sudo apt install build-essential curl wget file libwebkit2gtk-4.1-dev libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
```

Then, from the repo root:

```bash
npm install
cd src/desktop && npm ci && cd ../..
npm run desktop:dev
```

The desktop app talks to a running server, so start one in another terminal. See [docs/desktop.md](docs/desktop.md).

## Checks

Run the checks for the parts you changed before opening a pull request. CI runs all of them.

| Area | Commands |
| --- | --- |
| Backend | `npm run typecheck` and `npm test` |
| Desktop (frontend) | in `src/desktop`: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test` |
| Desktop (Rust) | in `src/desktop`: `cargo fmt --manifest-path src-tauri/Cargo.toml --check`, `npm run test:rust`, `npm run clippy` |
| Flutter | `npm run analyze:app` and `npm run test:app` (or `flutter analyze` and `flutter test` in `src/app`) |

From the repo root, `npm run desktop:test` runs the desktop typecheck, lint, unit tests and Rust tests in one go. The formatting checks (`npm run format:check` and `cargo fmt --check`) are not part of it, so run them separately. Details are in [docs/testing.md](docs/testing.md).

## Code style

- Match the existing style in the file you are editing.
- Keep the backend and the desktop UI in TypeScript, the desktop native side in Rust, and the mobile client in Dart.
- Prefer small, focused functions and explicit error handling.
- Do not add comments that restate the code. Use comments only when the reason for a decision is not obvious.
- Do not commit generated files, build output, `node_modules`, `.env`, signing keys, or local machine paths.

## Branches and pull requests

- Branch off `main` and open the pull request against `main`. Name branches by type, for example `feat/desktop-chat` or `fix/queue-ordering`.
- Keep each pull request focused on one problem.
- Describe what changed, why, and how you tested it. The pull request template has a checklist.
- Include screenshots or recordings for UI changes.
- Update the docs and `.env.example` when you add or change configuration.
- Make sure the diff contains no secrets and no unrelated reformatting.
- CI has to pass. Pull requests are squash merged, so the pull request title becomes the commit message on `main`. Write it like a conventional commit.

We may ask for changes before merging. By submitting a pull request you agree that your contribution is licensed under the project's [AGPL-3.0-only license](LICENSE).

## Commit messages

Use [conventional commits](https://www.conventionalcommits.org/): a type, an optional scope, and a short lowercase summary.

```text
feat(desktop): add chat history search
fix: keep conversation compaction in order
docs: split readme into docs folder
test(desktop): cover tool approvals
build(deps): bump puppeteer
```

Common types are `feat`, `fix`, `docs`, `test`, `refactor`, `build`, `ci` and `chore`. Add a body when the change needs context. Reference issues with `Fixes #123` or `Refs #123`.

## Community

Be respectful and constructive. Everyone interacting with the project is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

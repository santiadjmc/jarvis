# Setup

Detailed server setup. The short version is in the [README](../README.md#quick-start).

## Requirements

| Component | Needed for | Notes |
| --- | --- | --- |
| **Node.js 22.19+** | the server | `engines.node` is `>=22.19` (CI runs Node 24). |
| A model endpoint | chat | Any OpenAI-compatible `/v1` API. [Ollama](https://ollama.com/) is the path of least resistance. |
| An embedding model (for example `nomic-embed-text` on Ollama) | memory recall (optional) | Set it as the `embedding` role. Without one, memory search is keyword-only, and `jarvis doctor` and the startup log warn about it. |
| **Flutter** (stable, Dart SDK ≥ 3.13.2) | the Android client | Set by `environment.sdk` in `src/app/pubspec.yaml`. |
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

## Android app

Download `jarvis-<version>-arm64-v8a.apk` (or `-universal.apk` when unsure) from the [releases page](https://github.com/santiadjmc/jarvis/releases), open it on the phone and allow installs from that source. Details, including signing, are in [mobile](mobile.md#install-the-apk).

## Desktop app

Installers for Windows, macOS and Linux are attached to each release on the [releases page](https://github.com/santiadjmc/jarvis/releases). The app only needs the server address and your API key, see [desktop](desktop.md#first-launch). To build it yourself instead, see [desktop](desktop.md#requirements-for-building-from-source).

### Windows

1. Download `Jarvis_<version>_x64-setup.exe` (or the `.msi`) and run it. It installs for your user and needs no administrator rights.
2. Builds that are not code signed make SmartScreen show "Windows protected your PC". Choose **More info**, then **Run anyway**. This only appears the first time.

### macOS

1. Download the `.dmg` that matches your Mac (`aarch64` for Apple silicon, `x64` for Intel), open it and drag Jarvis to Applications.
2. Builds that are not signed and notarized are blocked by Gatekeeper ("Jarvis cannot be opened because the developer cannot be verified"). Right-click Jarvis in Applications, choose **Open**, then **Open** again. If macOS only offers to move it to the Bin, open System Settings, Privacy & Security, and press **Open Anyway** next to the Jarvis message. As a last resort, run `xattr -dr com.apple.quarantine /Applications/Jarvis.app`.
3. The first time you use voice, macOS asks for microphone access.

### Linux

- **AppImage**: `chmod +x Jarvis_*.AppImage && ./Jarvis_*.AppImage`. It needs FUSE 2 (`libfuse2`) on most current distributions. The AppImage can update itself from Settings, About.
- **Debian, Ubuntu and derivatives**: `sudo apt install ./Jarvis_<version>_amd64.deb`. The package pulls in WebKitGTK, GTK 3, the AppIndicator library, ALSA and libsecret. Remove it with `sudo apt remove jarvis`.
- **Fedora and openSUSE**: `sudo dnf install ./Jarvis-<version>-1.x86_64.rpm`.

The app stores your key in the Secret Service, so a keyring such as GNOME Keyring, KWallet or KeePassXC has to be running. The global summon shortcut on Linux needs read access to your keyboards: the packages ship the udev rule but do not turn it on, see [desktop](desktop.md#linux-letting-jarvis-read-the-keyboards).

### Updating

Builds with update signing show **Check for updates** in Settings, About. Otherwise, download the new installer and install it over the old one; your settings and key are kept.

## Releasing

For the repository owner. A single workflow, `.github/workflows/release.yml`, builds the desktop installers and the Android APKs, and every release is a draft until you publish it.

1. Set the versions. The desktop version lives in the files `npm run desktop:version <version>` updates, see [desktop](desktop.md#releasing). The Android version is `version:` in `src/app/pubspec.yaml`, written as `<name>+<build>` (for example `1.1.0+2`). Raise the build number with every release, since Android refuses to update to a lower one.
2. Merge the bump, then tag the merge commit and push the tag:

   ```bash
   git tag v1.1.0 && git push origin v1.1.0
   ```

3. The workflow builds the desktop installers and creates the draft release. Once they succeed, it builds a release APK for arm64-v8a plus a universal one, checks them with `src/app/tool/verify_release_apk.sh` and attaches both to the same draft.
4. Open the draft, write the notes and publish it.

Running the workflow by hand (Actions, Release, Run workflow) builds without creating a release and keeps the results as workflow artifacts for seven days. The platform option limits it to `desktop` or `android`; `android` takes roughly fifteen minutes and leaves `jarvis-android` (or `jarvis-android-debug-signed` without signing secrets) as the artifact.

The APKs are signed with your key when `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD` are set, see [mobile](mobile.md#signing-secrets). Otherwise they are signed with the debug key and carry `-debug-signed` in the file name, so nobody mistakes them for a release build.

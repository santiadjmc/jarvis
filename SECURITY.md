# Security Policy

## Supported versions

Jarvis is developed on the `main` branch. Security fixes are applied there; older commits and forks are not supported.

## Reporting a vulnerability

Please do **not** open a public issue for security problems.

Use GitHub's private vulnerability reporting:

1. Open the repository's **Security** tab.
2. Choose **Report a vulnerability**.
3. Include the affected version or commit, a description, reproduction steps, and any suggested fix.

If private reporting is unavailable, email **santiadjmc@gmail.com** before disclosing details publicly.

We will acknowledge the report as soon as possible, investigate, and coordinate a fix and disclosure timeline with you. Please give us reasonable time to release a fix before publishing details.

## Scope

In scope:

- Authentication and authorization bypasses.
- Remote code execution, command injection, and path traversal.
- Server-side request forgery (SSRF) and unsafe URL handling.
- Secret leakage, credential handling, and token validation.
- Cross-site scripting and injection in server-rendered pages.
- Unsafe defaults that expose a self-hosted deployment.
- Vulnerabilities in Jarvis's own code, including the server, the CLI, the Flutter mobile app and the Tauri desktop app.
- Desktop app: bypasses of the Tauri IPC boundary (commands or permissions that let the web view reach more than it should), the API key leaving the Rust side or the system keychain, content security policy weaknesses, and unsafe handling of attachments or opened links.

Out of scope:

- Vulnerabilities in third-party dependencies that are already publicly known and have an upstream fix (report them upstream, but tell us if Jarvis needs a version bump).
- Issues that require an attacker to already control the host, the model, or the `.env` file.
- Prompt injection that only causes the model to produce misleading text.
- Missing hardening on a deployment that deliberately exposes the server to the public internet without a reverse proxy.

## Deployment guidance

Jarvis is a local-first assistant and assumes a trusted network.

- Do not expose the server directly to the internet. Put it behind a reverse proxy with TLS and strong authentication if remote access is required.
- Keep autonomy at `ask` (the default, `jarvis autonomy status`) unless you want Jarvis to act unattended. `on` skips approval prompts; `full` also lifts tool filters and the outbound, path and address guards, so only the instructions limit it. Both are admin-key only, every auto-executed call is audited (`jarvis audit`), and `jarvis autonomy off` or any client can switch it back immediately.
- Set `HOST=127.0.0.1` when you do not need LAN access from a phone.
- Behind a reverse proxy, set `TRUST_PROXY=1`.
- Use a long, random value for `JARVIS_MASTER_KEY`.
- Watchers (`jarvis watch`) read mail, calendar and GitHub on a schedule. Their text is untrusted: it is shown as plain, length-capped alert text and is never given to a model or used as an action parameter. Creating or changing a watcher from chat always needs your approval, even in `full` autonomy. Watcher actions are written by you, with fixed parameters, through the CLI. Keep `JARVIS_GITHUB_TOKEN` minimal (a classic token with `repo` scope is required by GitHub for this API).
- Never commit `.env`. If a secret was committed, rotate it immediately and remove it from git history.
- `fetch_url` blocks private and loopback addresses by default. Only set `JARVIS_FETCH_ALLOW_PRIVATE=1` if you accept the SSRF risk.
- The desktop app keeps your API key in the system keychain on the Rust side. If you find any path that exposes it to the web view, logs or disk, report it.
- Review the Android permissions in `src/app/android/app/src/main/AndroidManifest.xml`. Disable device capabilities you do not use.

## Known limitations

- The model endpoint is trusted. A malicious or compromised model server can return hostile tool calls and content.
- In `full` autonomy a successful prompt injection can act with everything Jarvis can do, including reading local files and calling the network. The injection flagging (tainted conversations, quoted memories, restricted background tasks) stays on, but it no longer blocks the calls themselves. Use `full` only on machines and accounts you are willing to expose to that.
- The watcher engine is part of the Jarvis process: if the host is down or cut off, nothing alerts you. A "server is down" alert cannot fire for the machine it runs on; point an external uptime check at it if that matters.
- MCP servers you add (`jarvis mcp add`) run with your user's rights; their tools need approval by default but a server marked `autoApprove` does not.
- Tool output is untrusted input. Prompt injection through web pages, email, or files is possible; approvals reduce but do not eliminate the risk.
- The local data (the SQLite database with memories, chat history, tasks and calendar) is not encrypted at rest. Protect the host account and `JARVIS_DATA_DIR`.

More hardening advice is in [docs/security-notes.md](docs/security-notes.md).

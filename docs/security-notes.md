# Security notes

Report vulnerabilities privately as described in [SECURITY.md](../SECURITY.md). This page is practical hardening advice for running Jarvis.

- Jarvis is designed for a trusted local network. Do not expose the server directly to the public internet without a reverse proxy, TLS, and an authentication review.
- Behind a reverse proxy, set `TRUST_PROXY=1`. Otherwise a proxy on the same host makes every request look local. Jarvis also refuses to treat a request as local when it carries `X-Forwarded-For`, `Forwarded` or `X-Real-IP` headers, so `/oauth/google/start` then always needs the one-time link from the app's "Connect Google" button.
- `.env` contains secrets. It is git-ignored; keep it that way and rotate any key that has ever been committed.
- The server binds to `0.0.0.0` by default so phones on the LAN can connect. Set `HOST=127.0.0.1` if you only use a client on the same machine, such as the desktop app.
- `fetch_url`, `http_request`, `check_port` and the headless browser block loopback, private, link-local, and other reserved addresses by default (redirects and browser subresources included). Set `JARVIS_FETCH_ALLOW_PRIVATE=1` only if you understand the SSRF risk. `ping_host` is exempt so you can check LAN devices; it still resolves the name first and never passes option-like hosts to `ping`.
- The desktop app keeps your API key in the system keychain on the Rust side and talks to the server through Tauri commands, so the web view never holds it. Its content security policy only allows connections to the app itself and Tauri IPC.
- The Android client requests sensitive permissions (SMS, calls, contacts, location, accessibility) because device tools use them. Review the manifest and disable capabilities you do not need.
- Risky tools require approval (a request times out after 60 s). Keep `JARVIS_AUTO_APPROVE=0` unless you fully trust the model and the prompts it receives.
- The approval-free file tools (`read_file`, `list_dir`, `search_files`, `grep_files`) only read inside `JARVIS_FS_ROOTS`, and always refuse secrets: `.env` files, `~/.ssh`, `/etc/shadow`, `/etc/gshadow`, SSH host keys, TLS private keys, `.pem`/PEM key files, `JARVIS_DATA_DIR` and `/proc`.
- **Prompt-injection guardrails.** A conversation that has read external content (mail, web pages, search, Drive, browser, device screen or clipboard) is marked *tainted*. Scheduled tasks and subagents created from it are capped and run with only `JARVIS_TAINTED_RUN_TOOLS` (offline, read-only); memories it saves are stored as untrusted and shown to the model as quoted notes, not instructions. Outbound calls (`fetch_url`, `http_request`, `browser_open`, `device_open_url`, `browser_type`) are blocked only if they would send secret-looking values or data read from local files, git, the clipboard or memory (an approved call is only checked for secrets). Secret-looking strings are redacted from tool results. Every guarded action is logged as `Provenance guard: ...`.
- The headless browser keeps Chromium's sandbox on. Opting out with `JARVIS_BROWSER_NO_SANDBOX=1` is explicit and logged at startup; run Jarvis as a non-root user instead where you can.

See [authentication](authentication.md) for how keys and origins are checked and [configuration](configuration.md) for every variable mentioned here.

import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const dataDir = mkdtempSync(join(tmpdir(), "jarvis-claude-real-"));
export const configFile = join(dataDir, "jarvis.config.json");
export const wrapperDir = join(dataDir, "wrapper");
export const wrapper = join(wrapperDir, "claude");
export const claudeConfigDir = join(wrapperDir, "cfg");
export const MASTER_KEY = `jvs_real_${crypto.randomUUID().replace(/-/g, "")}_master`;

function findClaude(): string | undefined {
    const candidate = process.env.CLAUDE_REAL_BINARY?.trim();
    if (candidate) return candidate;
    try {
        return execFileSync(process.platform === "win32" ? "where" : "which", ["claude"], { encoding: "utf8" }).split(/\r?\n/)[0].trim() || undefined;
    } catch {
        return undefined;
    }
}

export const realClaude = process.platform === "win32" ? undefined : findClaude();

mkdirSync(claudeConfigDir, { recursive: true });
writeFileSync(wrapper, `#!/bin/sh
D="$(dirname "$0")"
export ANTHROPIC_BASE_URL="http://127.0.0.1:$(cat "$D/port")"
export ANTHROPIC_API_KEY=sk-ant-api03-mockmockmockmockmockmockmock
export CLAUDE_CONFIG_DIR="$D/cfg"
exec "${realClaude ?? "claude"}" "$@"
`);
chmodSync(wrapper, 0o755);

process.env.JARVIS_DATA_DIR = dataDir;
process.env.JARVIS_CONFIG_PATH = configFile;
process.env.JARVIS_MASTER_KEY = MASTER_KEY;
process.env.JARVIS_ROUTING = "always_fast";
process.env.JARVIS_MEMORY_AUTOLOAD = "0";
process.env.CORS_ORIGINS = "";
delete process.env.TRUST_PROXY;

writeFileSync(configFile, JSON.stringify({
    version: 1,
    providers: [{ id: "claude", type: "claude-cli", authMode: "none", enabled: true, flavor: "auto", binaryPath: wrapper, timeoutMs: 120000 }],
    models: [{ ref: "claude/haiku", capabilities: ["chat", "tools"] }],
    roles: { fast: "claude/haiku", deep: "claude/haiku" },
    defaultProvider: "claude",
}));

import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const dataDir = mkdtempSync(join(tmpdir(), "jarvis-claude-itest-"));
export const configFile = join(dataDir, "jarvis.config.json");
export const fakeDir = join(dataDir, "fake");
export const binary = join(dataDir, "claude");
export const MASTER_KEY = `jvs_citest_${crypto.randomUUID().replace(/-/g, "")}_master`;

mkdirSync(fakeDir, { recursive: true });
copyFileSync(join(__dirname, "fixtures", "fakeClaude.js"), binary);
chmodSync(binary, 0o755);

process.env.JARVIS_DATA_DIR = dataDir;
process.env.JARVIS_CONFIG_PATH = configFile;
process.env.JARVIS_MASTER_KEY = MASTER_KEY;
process.env.JARVIS_ROUTING = "always_fast";
process.env.JARVIS_MEMORY_AUTOLOAD = "0";
process.env.FAKE_DIR = fakeDir;
process.env.CLAUDE_CONFIG_DIR = join(dataDir, "claude-config");
process.env.CORS_ORIGINS = "";
delete process.env.TRUST_PROXY;

writeFileSync(configFile, JSON.stringify({
    version: 1,
    providers: [{ id: "claude", type: "claude-cli", authMode: "none", enabled: true, flavor: "auto", binaryPath: binary, passEnv: ["FAKE_DIR"] }],
    models: [
        { ref: "claude/sonnet", capabilities: ["chat", "tools"] },
        { ref: "claude/opus", capabilities: ["chat", "tools"] },
    ],
    roles: { fast: "claude/sonnet", deep: "claude/opus" },
    defaultProvider: "claude",
}));

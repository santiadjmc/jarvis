import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const dataDir = mkdtempSync(join(tmpdir(), "jarvis-itest-"));
export const configFile = join(dataDir, "jarvis.config.json");
export const MASTER_KEY = `jvs_itest_${crypto.randomUUID().replace(/-/g, "")}_master`;

process.env.JARVIS_DATA_DIR = dataDir;
process.env.JARVIS_CONFIG_PATH = configFile;
process.env.JARVIS_MASTER_KEY = MASTER_KEY;
process.env.JARVIS_ROUTING = "always_fast";
process.env.JARVIS_MEMORY_AUTOLOAD = "0";
process.env.CORS_ORIGINS = "";
delete process.env.TRUST_PROXY;

writeFileSync(configFile, JSON.stringify({
    version: 1,
    providers: [{ id: "fake", type: "openai-compatible", baseUrl: "http://fake.test/v1", authMode: "none", enabled: true, flavor: "generic" }],
    models: [
        { ref: "fake/fake-fast", capabilities: ["chat", "tools"] },
        { ref: "fake/fake-deep", capabilities: ["chat", "tools"] },
        { ref: "fake/fake-extra", capabilities: ["chat", "tools"] },
        { ref: "fake/fake-notools", capabilities: ["chat"] },
    ],
    roles: { fast: "fake/fake-fast", deep: "fake/fake-deep" },
    defaultProvider: "fake",
}));

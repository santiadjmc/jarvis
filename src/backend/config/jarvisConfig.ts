import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { homedir } from "os";
import { randomBytes } from "crypto";
import {
    ConfigValidationError, providerKeyEnvName, validateConfig,
    type JarvisConfig, type McpServerConfig, type ModelEntry, type ProviderConfig, type Roles,
} from "./schema";
import type { EnvLike } from "../ai/providers/factory";

export const DEFAULT_CONFIG_FILENAME = "jarvis.config.json";
export const LEGACY_PROVIDER_ID = "default";

export function dataDir(env: EnvLike = process.env): string {
    return env.JARVIS_DATA_DIR || join(homedir(), ".local", "share", "jarvis");
}

export function runDir(env: EnvLike = process.env): string {
    return join(dataDir(env), "run");
}

export function logDir(env: EnvLike = process.env): string {
    return env.JARVIS_LOG_DIR?.trim() || join(dataDir(env), "logs");
}

/** Non-secret config file. Override with JARVIS_CONFIG_PATH; defaults to <data dir>/jarvis.config.json. */
export function configPath(env: EnvLike = process.env): string {
    return env.JARVIS_CONFIG_PATH?.trim() || join(dataDir(env), DEFAULT_CONFIG_FILENAME);
}

function trimSlash(u: string): string {
    return u.replace(/\/+$/, "");
}

/**
 * Back-compat: build the equivalent of the legacy AI_* / OLLAMA_* env setup as a single
 * "default" openai-compatible provider. Bare model names keep resolving to it.
 */
export function synthesizeConfigFromEnv(env: EnvLike = process.env): JarvisConfig {
    const explicitBase = env.AI_BASE_URL?.trim();
    const legacyNative = env.OLLAMA_BASE_URL?.trim() || "http://127.0.0.1:11434";
    const baseUrl = explicitBase ? trimSlash(explicitBase) : `${trimSlash(legacyNative)}/v1`;
    const explicitNative = env.OLLAMA_BASE_URL?.trim();

    const fast = env.AI_MODEL?.trim() || env.OLLAMA_DEFAULT_MODEL?.trim() || undefined;
    const deep = env.AI_DEEP_MODEL?.trim() || env.OLLAMA_DEEP_MODEL?.trim() || fast;
    const embedding = env.OLLAMA_EMBEDDING_MODEL?.trim() || undefined;

    const setting = (env.AI_PROVIDER || "").trim().toLowerCase();
    const flavor = setting === "ollama" ? "ollama" : (setting === "openai" || setting === "openai-compatible" || setting === "generic") ? "generic" : "auto";
    const timeout = parseInt(env.AI_TIMEOUT || env.OLLAMA_TIMEOUT || "120000", 10);
    const hasKey = !!env.AI_API_KEY?.trim();

    const ref = (m: string) => `${LEGACY_PROVIDER_ID}/${m}`;
    const models: ModelEntry[] = [];
    const wanted: Array<[string | undefined, Array<"chat" | "tools" | "embedding">]> = [[fast, ["chat", "tools"]], [deep, ["chat", "tools"]], [embedding, ["embedding"]]];
    for (const [m, caps] of wanted) {
        if (m && !models.some(x => x.ref === ref(m))) models.push({ ref: ref(m), capabilities: caps });
    }

    return validateConfig({
        version: 1,
        providers: [{
            id: LEGACY_PROVIDER_ID,
            type: "openai-compatible",
            baseUrl,
            authMode: hasKey ? "api-key" : "none",
            ...(hasKey ? { apiKeyEnv: "AI_API_KEY" } : {}),
            enabled: true,
            flavor,
            ...(explicitNative ? { nativeBaseUrl: trimSlash(explicitNative) } : {}),
            ...(Number.isFinite(timeout) && timeout > 0 ? { timeoutMs: timeout } : {}),
        }],
        models,
        roles: {
            ...(fast ? { fast: ref(fast) } : {}),
            ...(deep ? { deep: ref(deep) } : {}),
            ...(embedding ? { embedding: ref(embedding) } : {}),
        },
        defaultProvider: LEGACY_PROVIDER_ID,
    }, "synthesized from AI_* environment variables");
}

export interface LoadedConfig {
    config: JarvisConfig;
    /** "file" when read from the config file, "env" when synthesized from legacy env vars. */
    source: "file" | "env";
    path: string;
}

export function loadConfig(opts: { path?: string; env?: EnvLike } = {}): LoadedConfig {
    const env = opts.env ?? process.env;
    const path = opts.path ?? configPath(env);
    if (!existsSync(path)) return { config: synthesizeConfigFromEnv(env), source: "env", path };
    let raw: unknown;
    try {
        raw = JSON.parse(readFileSync(path, "utf-8"));
    } catch (err: any) {
        throw new ConfigValidationError([`not valid JSON: ${err.message}`], path);
    }
    return { config: validateConfig(raw, path), source: "file", path };
}

/** Validate, then write atomically (temp file + rename). */
export function saveConfig(config: JarvisConfig, path: string = configPath()): JarvisConfig {
    const valid = validateConfig(config, "refusing to save");
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(valid, null, 2) + "\n", "utf-8");
    renameSync(tmp, path);
    return valid;
}

// ---- pure mutations (each returns a new, validated config) ----

export function addProvider(cfg: JarvisConfig, provider: Partial<ProviderConfig> & Pick<ProviderConfig, "id" | "type">): JarvisConfig {
    if (cfg.providers.some(p => p.id === provider.id)) throw new Error(`Provider "${provider.id}" already exists`);
    const keyless = provider.type === "claude-cli";
    const needsKey = !keyless && (provider.type !== "openai-compatible" || (provider.authMode && provider.authMode !== "none"));
    const next = {
        ...provider,
        authMode: provider.authMode ?? (provider.type === "openai-compatible" || keyless ? "none" : "api-key"),
        apiKeyEnv: provider.apiKeyEnv ?? (needsKey ? providerKeyEnvName(provider.id) : undefined),
    };
    return validateConfig({ ...cfg, providers: [...cfg.providers, next] });
}

export function updateProvider(cfg: JarvisConfig, id: string, patch: Partial<Omit<ProviderConfig, "id">>): JarvisConfig {
    if (!cfg.providers.some(p => p.id === id)) throw new Error(`Unknown provider "${id}"`);
    return validateConfig({ ...cfg, providers: cfg.providers.map(p => (p.id === id ? { ...p, ...patch, id } : p)) });
}

export function removeProvider(cfg: JarvisConfig, id: string): JarvisConfig {
    if (!cfg.providers.some(p => p.id === id)) throw new Error(`Unknown provider "${id}"`);
    for (const [role, ref] of Object.entries(cfg.roles)) {
        if (ref && ref.split("/")[0] === id) throw new Error(`Provider "${id}" is used by the "${role}" role (${ref}); reassign it first`);
    }
    if (cfg.defaultProvider === id) throw new Error(`Provider "${id}" is the default provider; set another default first`);
    return validateConfig({
        ...cfg,
        providers: cfg.providers.filter(p => p.id !== id),
        models: cfg.models.filter(m => m.ref.split("/")[0] !== id),
    });
}

export function setRole(cfg: JarvisConfig, role: keyof Roles, ref: string | undefined): JarvisConfig {
    if (!ref && (role === "fast" || role === "deep")) throw new Error(`The "${role}" role is required`);
    const roles = { ...cfg.roles, [role]: ref };
    if (!ref) delete roles[role];
    return validateConfig({ ...cfg, roles });
}

export function upsertModel(cfg: JarvisConfig, model: ModelEntry): JarvisConfig {
    const models = cfg.models.some(m => m.ref === model.ref) ? cfg.models.map(m => (m.ref === model.ref ? { ...m, ...model } : m)) : [...cfg.models, model];
    return validateConfig({ ...cfg, models });
}

export function removeModel(cfg: JarvisConfig, ref: string): JarvisConfig {
    for (const [role, r] of Object.entries(cfg.roles)) if (r === ref) throw new Error(`Model "${ref}" is assigned to the "${role}" role; reassign it first`);
    return validateConfig({ ...cfg, models: cfg.models.filter(m => m.ref !== ref) });
}

export function addMcpServer(cfg: JarvisConfig, server: Partial<McpServerConfig> & Pick<McpServerConfig, "id">): JarvisConfig {
    if (cfg.mcpServers.some(m => m.id === server.id)) throw new Error(`MCP server "${server.id}" already exists`);
    return validateConfig({ ...cfg, mcpServers: [...cfg.mcpServers, server] });
}

export function updateMcpServer(cfg: JarvisConfig, id: string, patch: Partial<Omit<McpServerConfig, "id">>): JarvisConfig {
    if (!cfg.mcpServers.some(m => m.id === id)) throw new Error(`Unknown MCP server "${id}"`);
    return validateConfig({ ...cfg, mcpServers: cfg.mcpServers.map(m => (m.id === id ? { ...m, ...patch, id } : m)) });
}

export function removeMcpServer(cfg: JarvisConfig, id: string): JarvisConfig {
    if (!cfg.mcpServers.some(m => m.id === id)) throw new Error(`Unknown MCP server "${id}"`);
    return validateConfig({ ...cfg, mcpServers: cfg.mcpServers.filter(m => m.id !== id) });
}

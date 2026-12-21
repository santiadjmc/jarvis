import { upsertEnvKey, removeEnvKey, defaultEnvPath } from "./envFile";
import {
    addMcpServer, addProvider, configPath, loadConfig, removeMcpServer, removeProvider, saveConfig, setRole, updateMcpServer, updateProvider, upsertModel, removeModel,
} from "./jarvisConfig";
import { providerKeyEnvName, type JarvisConfig, type McpServerConfig, type ModelEntry, type ProviderConfig, type Roles } from "./schema";
import { createAdapter, type EnvLike } from "../ai/providers/factory";
import type { ConnectionTestResult, DiscoveredModel, FetchLike } from "../ai/providers/types";

/**
 * Programmatic API for the (future) CLI: every call loads the current config (file, or the
 * env-synthesized equivalent), applies one change, validates, and saves atomically. Secrets go
 * to .env only; the config file just stores the env-var NAME.
 */
export interface AdminOptions {
    configPath?: string;
    envPath?: string;
    env?: EnvLike;
    fetchImpl?: FetchLike;
}

function ctx(o: AdminOptions) {
    return { env: o.env ?? process.env, path: o.configPath ?? configPath(o.env ?? process.env), envPath: o.envPath ?? defaultEnvPath() };
}

function mutate(o: AdminOptions, fn: (c: JarvisConfig) => JarvisConfig): JarvisConfig {
    const { env, path } = ctx(o);
    return saveConfig(fn(loadConfig({ path, env }).config), path);
}

export function getConfig(o: AdminOptions = {}): JarvisConfig {
    const { env, path } = ctx(o);
    return loadConfig({ path, env }).config;
}

export function addProviderWithKey(provider: Partial<ProviderConfig> & Pick<ProviderConfig, "id" | "type">, apiKey: string | undefined, o: AdminOptions = {}): JarvisConfig {
    const next = mutate(o, c => addProvider(c, provider));
    if (apiKey) setProviderApiKey(provider.id, apiKey, o);
    return next;
}

export function updateProviderConfig(id: string, patch: Partial<Omit<ProviderConfig, "id">>, o: AdminOptions = {}): JarvisConfig {
    return mutate(o, c => updateProvider(c, id, patch));
}

export function removeProviderAndKey(id: string, o: AdminOptions = {}, removeKey = true): JarvisConfig {
    const before = getConfig(o);
    const keyEnv = before.providers.find(p => p.id === id)?.apiKeyEnv;
    const next = mutate(o, c => removeProvider(c, id));
    // Only delete env vars that follow our naming scheme (never shared ones like AI_API_KEY).
    if (removeKey && keyEnv && keyEnv === providerKeyEnvName(id)) {
        removeEnvKey(keyEnv, ctx(o).envPath);
        delete (o.env ?? process.env)[keyEnv];
    }
    return next;
}

export function setProviderApiKey(id: string, apiKey: string, o: AdminOptions = {}): JarvisConfig {
    let cfg = getConfig(o);
    const p = cfg.providers.find(x => x.id === id);
    if (!p) throw new Error(`Unknown provider "${id}"`);
    const name = p.apiKeyEnv ?? providerKeyEnvName(id);
    if (!p.apiKeyEnv) cfg = mutate(o, c => updateProvider(c, id, { apiKeyEnv: name }));
    upsertEnvKey(name, apiKey, ctx(o).envPath);
    (o.env ?? process.env)[name] = apiKey;
    return cfg;
}

export function setRoleAssignment(role: keyof Roles, ref: string | undefined, o: AdminOptions = {}): JarvisConfig {
    return mutate(o, c => setRole(c, role, ref));
}

/** Provider that bare model names (no "<id>/" prefix) resolve to. */
export function setDefaultProvider(id: string, o: AdminOptions = {}): JarvisConfig {
    return mutate(o, c => {
        if (!c.providers.some(p => p.id === id)) throw new Error(`Unknown provider "${id}"`);
        return { ...c, defaultProvider: id };
    });
}

export function saveModel(model: ModelEntry, o: AdminOptions = {}): JarvisConfig {
    return mutate(o, c => upsertModel(c, model));
}

export function deleteModel(ref: string, o: AdminOptions = {}): JarvisConfig {
    return mutate(o, c => removeModel(c, ref));
}

function adapterFor(cfg: JarvisConfig, id: string, o: AdminOptions) {
    const p = cfg.providers.find(x => x.id === id);
    if (!p) throw new Error(`Unknown provider "${id}"`);
    return createAdapter(p, ctx(o).env, o.fetchImpl);
}

export async function discoverModels(id: string, o: AdminOptions = {}): Promise<DiscoveredModel[]> {
    return adapterFor(getConfig(o), id, o).listModels();
}

export async function testProvider(idOrConfig: string | ProviderConfig, o: AdminOptions = {}): Promise<ConnectionTestResult> {
    const env = ctx(o).env;
    const adapter = typeof idOrConfig === "string" ? adapterFor(getConfig(o), idOrConfig, o) : createAdapter(idOrConfig, env, o.fetchImpl);
    return adapter.testConnection();
}

export function addMcpServerConfig(server: Partial<McpServerConfig> & Pick<McpServerConfig, "id">, o: AdminOptions = {}): JarvisConfig {
    return mutate(o, c => addMcpServer(c, server));
}

export function updateMcpServerConfig(id: string, patch: Partial<Omit<McpServerConfig, "id">>, o: AdminOptions = {}): JarvisConfig {
    return mutate(o, c => updateMcpServer(c, id, patch));
}

export function removeMcpServerConfig(id: string, o: AdminOptions = {}): JarvisConfig {
    return mutate(o, c => removeMcpServer(c, id));
}

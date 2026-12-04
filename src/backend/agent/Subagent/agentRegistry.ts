import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import Log from "../../Log";
import {
    AgentDefinitionSchema,
    type AgentSource,
    type ResolvedAgent,
    type SubagentDefinition,
} from "./agentSchema";

export type { SubagentDefinition, ResolvedAgent } from "./agentSchema";

/**
 * Where agents come from, lowest to highest precedence:
 *  1. bundled `agents.json` next to this file;
 *  2. legacy `<data dir>/agents.json` (pre-existing behaviour: when present it REPLACES the bundled list);
 *  3. `<data dir>/agents/*.json`: one agent object per file (or `{ "agents": [...] }`), same id overrides.
 */
const BUNDLED_AGENTS_PATH = join(__dirname, "agents.json");

export function dataDir(): string {
    return process.env.JARVIS_DATA_DIR || join(homedir(), ".local", "share", "jarvis");
}
export function legacyAgentsPath(): string { return join(dataDir(), "agents.json"); }
export function userAgentsDir(): string { return join(dataDir(), "agents"); }

function parseEntries(raw: unknown, file: string): unknown[] {
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === "object") {
        const r = raw as Record<string, unknown>;
        if (Array.isArray(r.agents)) return r.agents;
        if (typeof r.id === "string") return [raw];
    }
    Log.warn("Ignoring agent file with unrecognised shape", { file });
    return [];
}

function loadFile(path: string, source: AgentSource): ResolvedAgent[] {
    let raw: unknown;
    try {
        raw = JSON.parse(readFileSync(path, "utf-8"));
    } catch (err: any) {
        Log.warn("Failed to read agent definitions", { path, error: err.message });
        return [];
    }
    const out: ResolvedAgent[] = [];
    for (const entry of parseEntries(raw, path)) {
        const parsed = AgentDefinitionSchema.safeParse(entry);
        if (!parsed.success) {
            Log.warn("Skipping invalid agent definition", { path, issues: parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`) });
            continue;
        }
        out.push({ ...parsed.data, source });
    }
    return out;
}

function load(): ResolvedAgent[] {
    const byId = new Map<string, ResolvedAgent>();
    const put = (list: ResolvedAgent[], bundledIds: Set<string>) => {
        for (const a of list) {
            const key = a.id.toLowerCase();
            byId.set(key, bundledIds.has(key) ? { ...a, overridesBundled: true } : a);
        }
    };
    const bundled = existsSync(BUNDLED_AGENTS_PATH) ? loadFile(BUNDLED_AGENTS_PATH, "bundled") : [];
    const bundledIds = new Set(bundled.map(a => a.id.toLowerCase()));
    if (existsSync(legacyAgentsPath())) {
        put(loadFile(legacyAgentsPath(), "legacy"), new Set());
    } else {
        put(bundled, new Set());
    }
    const dir = userAgentsDir();
    if (existsSync(dir)) {
        for (const f of readdirSync(dir).filter(n => n.toLowerCase().endsWith(".json")).sort()) {
            put(loadFile(join(dir, f), "user"), new Set([...bundledIds, ...byId.keys()]));
        }
    }
    return Array.from(byId.values());
}

let cache: { dir: string; agents: ResolvedAgent[] } | null = null;

export function reloadAgents(): ResolvedAgent[] {
    cache = { dir: dataDir(), agents: load() };
    return cache.agents;
}

export function listAgents(): ResolvedAgent[] {
    if (!cache || cache.dir !== dataDir()) reloadAgents();
    return cache!.agents;
}

export function getAgent(id: string): ResolvedAgent | undefined {
    return listAgents().find(a => a.id.toLowerCase() === id.toLowerCase());
}

export function bundledAgents(): ResolvedAgent[] {
    return existsSync(BUNDLED_AGENTS_PATH) ? loadFile(BUNDLED_AGENTS_PATH, "bundled") : [];
}

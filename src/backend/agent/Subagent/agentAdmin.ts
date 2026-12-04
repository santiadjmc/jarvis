import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from "fs";
import { join } from "path";
import {
    bundledAgents, getAgent as registryGet, listAgents as registryList, reloadAgents, userAgentsDir,
} from "./agentRegistry";
import { validateDefinition, type ResolvedAgent, type SubagentDefinition, type SubagentDefinitionInput, type ValidationReport } from "./agentSchema";

/**
 * Programmatic admin API for user-defined agents (the CLI calls this).
 * User agents live one-per-file in `<data dir>/agents/<id>.json`; writes are atomic (temp + rename).
 * Creating an agent with a bundled id is an override; deleting that file restores the bundled one.
 */
export type { ValidationReport } from "./agentSchema";

export class AgentAdminError extends Error {
    constructor(message: string, public readonly code: "invalid" | "exists" | "not_found" | "builtin") {
        super(message);
        this.name = "AgentAdminError";
    }
}

const SAFE_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/i;

function fileFor(id: string): string {
    // Ids come from CLI/admin callers: never let one escape the agents directory (path traversal).
    if (!SAFE_ID.test(id)) throw new AgentAdminError(`Invalid agent id "${id}": use 1-48 letters, digits, '-' or '_'`, "invalid");
    return join(userAgentsDir(), `${id.toLowerCase()}.json`);
}

function writeAtomic(path: string, def: SubagentDefinition): void {
    mkdirSync(userAgentsDir(), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(def, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, path);
}

/** Validates without saving. Also flags tool names no registered tool matches. */
export function validateAgent(input: unknown): ValidationReport {
    const report = validateDefinition(input);
    if (report.ok && report.agent) {
        // Lazy so the admin API doesn't pull the whole tool registry in at import time.
        const toolRegistry = require("../../tools/registry").default as { has(n: string): boolean };
        const names = [...(report.agent.tools?.allow ?? []), ...(report.agent.tools?.deny ?? [])];
        for (const n of names) if (!toolRegistry.has(n)) report.warnings.push(`unknown tool "${n}"`);
    }
    return report;
}

export function listAgents(): ResolvedAgent[] {
    return registryList();
}

export function getAgent(id: string): ResolvedAgent | undefined {
    return registryGet(id);
}

export function createAgent(input: SubagentDefinitionInput): ResolvedAgent {
    const report = validateAgent(input);
    if (!report.ok || !report.agent) throw new AgentAdminError(report.errors.join("; "), "invalid");
    const def = report.agent;
    if (existsSync(fileFor(def.id))) throw new AgentAdminError(`Agent "${def.id}" already exists; use updateAgent`, "exists");
    const existing = registryGet(def.id);
    if (existing && existing.source !== "bundled") throw new AgentAdminError(`Agent "${def.id}" already exists (${existing.source}); use updateAgent`, "exists");
    writeAtomic(fileFor(def.id), def);
    reloadAgents();
    return registryGet(def.id)!;
}

/** Merges `patch` over the current definition (id can't change). Updating a bundled agent writes a user override. */
export function updateAgent(id: string, patch: Partial<SubagentDefinitionInput>): ResolvedAgent {
    const current = registryGet(id);
    if (!current) throw new AgentAdminError(`Unknown agent "${id}"`, "not_found");
    if (current.source === "legacy") throw new AgentAdminError(`Agent "${id}" comes from the legacy agents.json; create a new agent in agents/ to override it`, "builtin");
    const { source: _s, overridesBundled: _o, ...base } = current;
    const merged = { ...base, ...patch, id: current.id };
    for (const [k, v] of Object.entries(merged)) if (v === null) delete (merged as any)[k]; // null clears an optional field
    const report = validateAgent(merged);
    if (!report.ok || !report.agent) throw new AgentAdminError(report.errors.join("; "), "invalid");
    writeAtomic(fileFor(current.id), report.agent);
    reloadAgents();
    return registryGet(current.id)!;
}

export function deleteAgent(id: string): { deleted: true; restoredBundled: boolean } {
    const path = fileFor(id);
    if (!existsSync(path)) {
        const current = registryGet(id);
        if (!current) throw new AgentAdminError(`Unknown agent "${id}"`, "not_found");
        throw new AgentAdminError(`Agent "${id}" is ${current.source}, not user-defined; only files in the agents/ directory can be deleted`, "builtin");
    }
    unlinkSync(path);
    reloadAgents();
    return { deleted: true, restoredBundled: bundledAgents().some(a => a.id.toLowerCase() === id.toLowerCase()) && !!registryGet(id) };
}

/** Raw files that failed validation, so the CLI can show why an agent is missing. */
export function listInvalidFiles(): { file: string; errors: string[] }[] {
    const dir = userAgentsDir();
    if (!existsSync(dir)) return [];
    const out: { file: string; errors: string[] }[] = [];
    for (const f of readdirSync(dir).filter(n => n.toLowerCase().endsWith(".json"))) {
        try {
            const raw = JSON.parse(readFileSync(join(dir, f), "utf-8"));
            const entries = Array.isArray(raw?.agents) ? raw.agents : [raw];
            for (const e of entries) {
                const r = validateDefinition(e);
                if (!r.ok) out.push({ file: f, errors: r.errors });
            }
        } catch (err: any) {
            out.push({ file: f, errors: [`unreadable JSON: ${err.message}`] });
        }
    }
    return out;
}

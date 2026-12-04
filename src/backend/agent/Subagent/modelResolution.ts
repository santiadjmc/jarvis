import type { ResolvedAgent } from "./agentSchema";

export interface ModelRoles {
    getActive(): string;
    getDeep(): string;
    getSubagent(): string;
    resolveAlias(name: string): string;
}

/**
 * Resolves an agent's `model` / `fallbackModel` spec to a model id the provider registry understands:
 * `role:fast|deep|subagent` -> that role's model, an alias -> its model, anything else (a bare name or
 * "<provider>/<model>") passes through for the registry to resolve.
 */
export function resolveModelSpec(spec: string | undefined, mm: ModelRoles): string | undefined {
    if (!spec) return undefined;
    const m = /^role:(fast|deep|subagent)$/i.exec(spec.trim());
    if (m) {
        const role = m[1].toLowerCase();
        return role === "fast" ? mm.getActive() : role === "deep" ? mm.getDeep() : mm.getSubagent();
    }
    return mm.resolveAlias(spec.trim());
}

/** Ordered model candidates for a run: primary, then the fallback (if different). */
export function modelCandidates(agent: ResolvedAgent | undefined, mm: ModelRoles): string[] {
    const primary = resolveModelSpec(agent?.model, mm)
        ?? (agent?.role ? resolveModelSpec(`role:${agent.role}`, mm) : undefined)
        ?? mm.getSubagent();
    const out = [primary];
    const fb = resolveModelSpec(agent?.fallbackModel, mm);
    if (fb && fb !== primary) out.push(fb);
    return out;
}

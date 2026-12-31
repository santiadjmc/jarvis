import Log from "../../Log";
import type { ResolvedAgent } from "./agentSchema";

export interface ModelRoles {
    getActive(): string;
    getDeep(): string;
    getSubagent(): string;
    resolveAlias(name: string): string;
    validate?(input: string): { id?: string; error?: string };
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

function usable(spec: string | undefined, mm: ModelRoles, agentId: string | undefined, field: string): string | undefined {
    const resolved = resolveModelSpec(spec, mm);
    if (!resolved || !mm.validate) return resolved;
    const check = mm.validate(resolved);
    if (!check.error) return resolved;
    Log.warn("Subagent model is not available, falling back to the subagent role", { agent: agentId, field, model: resolved, reason: check.error });
    return undefined;
}

/** Ordered model candidates for a run: primary, then the fallback (if different). */
export function modelCandidates(agent: ResolvedAgent | undefined, mm: ModelRoles): string[] {
    const primary = usable(agent?.model, mm, agent?.id, "model")
        ?? (agent?.role ? resolveModelSpec(`role:${agent.role}`, mm) : undefined)
        ?? mm.getSubagent();
    const out = [primary];
    const fb = usable(agent?.fallbackModel, mm, agent?.id, "fallbackModel");
    if (fb && fb !== primary) out.push(fb);
    return out;
}

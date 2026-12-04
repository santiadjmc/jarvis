import { z } from "zod";

/**
 * Subagent definition. The original agents.json shape ({id, name, description, model}) is a valid
 * subset: every new field is optional, so old files keep loading unchanged.
 */
const agentId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/i, "id must be 1-48 chars: letters, digits, '-' or '_'");
const toolName = z.string().min(1).max(100);

export const AGENT_ROLES = ["fast", "deep", "subagent"] as const;
export type AgentRole = typeof AGENT_ROLES[number];

export const AgentDefinitionSchema = z.object({
    id: agentId,
    name: z.string().min(1).max(80),
    description: z.string().min(1).max(2000),
    /** "<provider>/<model>", a bare model name, a configured alias, or "role:fast|deep|subagent". Omitted: the `subagent` role. */
    model: z.string().min(1).max(200).optional(),
    /** Convenience for `model: "role:<role>"`; `model` wins when both are set. */
    role: z.enum(AGENT_ROLES).optional(),
    /** Same forms as `model`; tried when the primary model fails with a provider error. */
    fallbackModel: z.string().min(1).max(200).optional(),
    /** Persona / extra instructions appended to the base subagent prompt. */
    systemPrompt: z.string().max(12000).optional(),
    tools: z.object({
        /** When set, only these tools (still limited to approval-free server tools). */
        allow: z.array(toolName).max(200).optional(),
        /** Always removed, even if allowed. */
        deny: z.array(toolName).max(200).optional(),
    }).optional(),
    /** Max LLM<->tool round trips. Default: JARVIS_MAX_TOOL_TURNS, else unlimited. */
    maxSteps: z.number().int().min(1).max(500).optional(),
    /** Wall-clock budget for the whole run. Default: JARVIS_SUBAGENT_TIMEOUT_MS (10 min). */
    timeoutMs: z.number().int().min(1000).max(3_600_000).optional(),
    temperature: z.number().min(0).max(2).optional(),
    /** May this agent call delegate_task itself? Depth is capped by JARVIS_SUBAGENT_MAX_DEPTH. */
    canSpawn: z.boolean().default(false),
});

export type SubagentDefinition = z.infer<typeof AgentDefinitionSchema>;
/** Input form: defaulted fields optional. */
export type SubagentDefinitionInput = z.input<typeof AgentDefinitionSchema>;

export type AgentSource = "bundled" | "legacy" | "user";
export type ResolvedAgent = SubagentDefinition & { source: AgentSource; overridesBundled?: boolean };

export interface ValidationReport {
    ok: boolean;
    errors: string[];
    warnings: string[];
    agent?: SubagentDefinition;
}

const KNOWN_KEYS = new Set(Object.keys(AgentDefinitionSchema.shape));

export function validateDefinition(input: unknown): ValidationReport {
    const parsed = AgentDefinitionSchema.safeParse(input);
    const warnings: string[] = [];
    if (input && typeof input === "object" && !Array.isArray(input)) {
        for (const k of Object.keys(input)) if (!KNOWN_KEYS.has(k)) warnings.push(`unknown field "${k}" ignored`);
    }
    if (!parsed.success) {
        return { ok: false, errors: parsed.error.issues.map(i => `${i.path.join(".") || "(root)"}: ${i.message}`), warnings };
    }
    const a = parsed.data;
    const allow = a.tools?.allow ?? [];
    const overlap = allow.filter(t => a.tools?.deny?.includes(t));
    if (overlap.length) warnings.push(`tools in both allow and deny (deny wins): ${overlap.join(", ")}`);
    if (a.canSpawn && a.tools?.allow && !a.tools.allow.includes("delegate_task")) {
        warnings.push("canSpawn is true but tools.allow does not include delegate_task");
    }
    return { ok: true, errors: [], warnings, agent: a };
}

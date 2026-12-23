import { z } from "zod";
import { checkExtraArgs } from "../ai/providers/claudeCli/extraArgs";
import { passEnvProblem } from "../ai/providers/claudeCli/env";

export const PROVIDER_TYPES = ["anthropic", "openai", "openai-compatible", "claude-cli"] as const;
export type ProviderType = (typeof PROVIDER_TYPES)[number];
export const PROVIDER_CAPABILITIES: Record<ProviderType, { embeddings: boolean }> = {
    anthropic: { embeddings: false },
    openai: { embeddings: true },
    "openai-compatible": { embeddings: true },
    "claude-cli": { embeddings: false },
};

export function providerSupportsEmbeddings(type: ProviderType): boolean {
    return PROVIDER_CAPABILITIES[type].embeddings;
}

export const AUTH_MODES = ["api-key", "none"] as const;
export type AuthMode = (typeof AUTH_MODES)[number];
export const CAPABILITIES = ["chat", "tools", "vision", "reasoning", "embedding"] as const;

function modelRefField() {
    return z.string().regex(/^[a-z0-9][a-z0-9_-]*\/.+$/, "model ref must look like <providerId>/<modelId>");
}

const providerId = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, "provider id must be lowercase letters, digits, '-' or '_' (no '/')");
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be an environment variable NAME (e.g. JARVIS_PROVIDER_OPENAI_API_KEY), not the secret itself");

function defaultKeylessAuth(value: unknown): unknown {
    if (!value || typeof value !== "object") return value;
    let out = value as Record<string, unknown>;
    if ("allowedBuiltinTools" in out) {
        const { allowedBuiltinTools: _dropped, ...rest } = out;
        out = rest;
    }
    if (out.type === "claude-cli" && out.authMode === undefined) out = { ...out, authMode: "none" };
    return out;
}

const ProviderObject = z.object({
    id: providerId,
    type: z.enum(PROVIDER_TYPES),
    /** Required for openai-compatible; defaults to the vendor URL for anthropic/openai. */
    baseUrl: z.string().url("baseUrl must be an absolute URL").optional(),
    authMode: z.enum(AUTH_MODES).default("api-key"),
    /** NAME of the env var that holds the secret. The secret itself never lives in this file. */
    apiKeyEnv: envName.optional(),
    enabled: z.boolean().default(true),
    /** openai-compatible only: auto-detect Ollama (default), or force it on/off. */
    flavor: z.enum(["auto", "ollama", "generic"]).default("auto"),
    /** Ollama native API root when it differs from baseUrl without "/v1". */
    nativeBaseUrl: z.string().url().optional(),
    timeoutMs: z.number().int().positive().optional(),
    binaryPath: z.string().min(1).optional(),
    defaultModel: z.string().min(1).optional(),
    extraArgs: z.array(z.string()).optional(),
    passEnv: z.array(z.string().min(1)).optional(),
    idleTimeoutMs: z.number().int().nonnegative().optional(),
    maxConcurrent: z.number().int().positive().max(16).optional(),
    fallbackModel: modelRefField().optional(),
    voiceWarm: z.boolean().optional(),
    voiceWarmIdleMs: z.number().int().positive().max(3_600_000).optional(),
});

export const ProviderSchema = z.preprocess(defaultKeylessAuth, ProviderObject.superRefine((p, ctx) => {
    if (p.type === "openai-compatible" && !p.baseUrl) {
        ctx.addIssue({ code: "custom", path: ["baseUrl"], message: "baseUrl is required for openai-compatible providers" });
    }
    if (p.type === "openai" && p.authMode !== "api-key") {
        ctx.addIssue({ code: "custom", path: ["authMode"], message: "openai providers require authMode \"api-key\"" });
    }
    if (p.type === "claude-cli") {
        if (p.authMode !== "none") ctx.addIssue({ code: "custom", path: ["authMode"], message: "claude-cli providers use the local claude login; authMode must be \"none\"" });
        if (p.apiKeyEnv) ctx.addIssue({ code: "custom", path: ["apiKeyEnv"], message: "claude-cli providers take no API key" });
        if (p.baseUrl) ctx.addIssue({ code: "custom", path: ["baseUrl"], message: "claude-cli providers do not use a base URL" });
        for (const problem of checkExtraArgs(p.extraArgs ?? [])) ctx.addIssue({ code: "custom", path: ["extraArgs"], message: problem });
        for (const name of p.passEnv ?? []) {
            const problem = passEnvProblem(name);
            if (problem) ctx.addIssue({ code: "custom", path: ["passEnv"], message: problem });
        }
    } else if (p.binaryPath || p.defaultModel || p.extraArgs || p.passEnv || p.idleTimeoutMs !== undefined || p.maxConcurrent || p.fallbackModel || p.voiceWarm !== undefined || p.voiceWarmIdleMs !== undefined) {
        ctx.addIssue({ code: "custom", path: ["type"], message: "binaryPath, defaultModel, extraArgs, passEnv, idleTimeoutMs, maxConcurrent, fallbackModel, voiceWarm and voiceWarmIdleMs only apply to claude-cli providers" });
    }
    if (p.type === "anthropic" && p.authMode === "none") {
        ctx.addIssue({ code: "custom", path: ["authMode"], message: "anthropic providers require authMode \"api-key\"" });
    }
}));

const modelRef = z.string().regex(/^[a-z0-9][a-z0-9_-]*\/.+$/, "model ref must look like <providerId>/<modelId>");

export const ModelSchema = z.object({
    ref: modelRef,
    alias: z.string().min(1).optional(),
    contextWindow: z.number().int().positive().optional(),
    capabilities: z.array(z.enum(CAPABILITIES)).optional(),
});

export const RolesSchema = z.object({
    fast: modelRef.optional(),
    deep: modelRef.optional(),
    embedding: modelRef.optional(),
    subagent: modelRef.optional(),
    voiceFast: modelRef.optional(),
});

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function isLocalMcpUrl(value: string): boolean {
    try {
        const u = new URL(value);
        return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password && LOCAL_HOSTS.has(u.hostname.toLowerCase());
    } catch {
        return false;
    }
}

export const McpServerSchema = z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,23}$/, "mcp server id must be lowercase letters, digits or '-' (max 24 characters)"),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).optional(),
    passEnv: z.array(envName).optional(),
    cwd: z.string().min(1).optional(),
    url: z.string().url("url must be an absolute URL").optional(),
    enabled: z.boolean().default(true),
    autoApprove: z.boolean().default(false),
    timeoutMs: z.number().int().positive().optional(),
}).superRefine((s, ctx) => {
    if (!!s.command === !!s.url) ctx.addIssue({ code: "custom", path: ["command"], message: "set exactly one of command (stdio) or url (a 127.0.0.1/localhost HTTP endpoint)" });
    if (s.url && !isLocalMcpUrl(s.url)) ctx.addIssue({ code: "custom", path: ["url"], message: "only local MCP servers are allowed: the url must be http(s) on 127.0.0.1, localhost or [::1]" });
    if (s.url && (s.args || s.env || s.passEnv || s.cwd)) ctx.addIssue({ code: "custom", path: ["url"], message: "args, env, passEnv and cwd only apply to stdio servers" });
});

export const JarvisConfigSchema = z.object({
    version: z.literal(1).default(1),
    providers: z.array(ProviderSchema),
    mcpServers: z.array(McpServerSchema).default([]),
    models: z.array(ModelSchema).default([]),
    roles: RolesSchema,
    /** Provider that bare model names resolve to. Defaults to the provider of the fast role. */
    defaultProvider: providerId.optional(),
}).superRefine((cfg, ctx) => {
    const ids = new Set<string>();
    cfg.providers.forEach((p, i) => {
        if (ids.has(p.id)) ctx.addIssue({ code: "custom", path: ["providers", i, "id"], message: `duplicate provider id "${p.id}"` });
        ids.add(p.id);
    });
    const mcpIds = new Set<string>();
    cfg.mcpServers.forEach((m, i) => {
        if (mcpIds.has(m.id)) ctx.addIssue({ code: "custom", path: ["mcpServers", i, "id"], message: `duplicate mcp server id "${m.id}"` });
        mcpIds.add(m.id);
    });
    const checkRef = (ref: string | undefined, path: (string | number)[]) => {
        if (!ref) return;
        const pid = ref.split("/")[0];
        if (!ids.has(pid)) ctx.addIssue({ code: "custom", path, message: `unknown provider "${pid}" in model ref "${ref}"` });
    };
    const seen = new Set<string>();
    cfg.models.forEach((m, i) => {
        checkRef(m.ref, ["models", i, "ref"]);
        if (seen.has(m.ref)) ctx.addIssue({ code: "custom", path: ["models", i, "ref"], message: `duplicate model ref "${m.ref}"` });
        seen.add(m.ref);
    });
    checkRef(cfg.roles.fast, ["roles", "fast"]);
    checkRef(cfg.roles.deep, ["roles", "deep"]);
    checkRef(cfg.roles.embedding, ["roles", "embedding"]);
    checkRef(cfg.roles.subagent, ["roles", "subagent"]);
    checkRef(cfg.roles.voiceFast, ["roles", "voiceFast"]);
    if (cfg.defaultProvider && !ids.has(cfg.defaultProvider)) {
        ctx.addIssue({ code: "custom", path: ["defaultProvider"], message: `unknown provider "${cfg.defaultProvider}"` });
    }
    cfg.providers.forEach((p, i) => {
        if (!p.fallbackModel) return;
        checkRef(p.fallbackModel, ["providers", i, "fallbackModel"]);
        if (p.fallbackModel.split("/")[0] === p.id) ctx.addIssue({ code: "custom", path: ["providers", i, "fallbackModel"], message: "fallbackModel must point at a different provider" });
    });
    const emb = cfg.roles.embedding;
    if (emb) {
        const p = cfg.providers.find(x => x.id === emb.split("/")[0]);
        if (p && !providerSupportsEmbeddings(p.type)) {
            ctx.addIssue({ code: "custom", path: ["roles", "embedding"], message: `Provider "${p.id}" (${p.type}) has no embeddings API; point the embedding role at an openai or openai-compatible provider` });
        }
    }
});

export type ProviderConfig = z.infer<typeof ProviderObject>;
export type ModelEntry = z.infer<typeof ModelSchema>;
export type McpServerConfig = z.infer<typeof McpServerSchema>;
export type Roles = z.infer<typeof RolesSchema>;
export type JarvisConfig = z.infer<typeof JarvisConfigSchema>;

export class ConfigValidationError extends Error {
    constructor(public readonly issues: string[], source?: string) {
        super(`Invalid Jarvis config${source ? ` (${source})` : ""}:\n${issues.map(i => `  - ${i}`).join("\n")}`);
        this.name = "ConfigValidationError";
    }
}

export function validateConfig(raw: unknown, source?: string): JarvisConfig {
    const res = JarvisConfigSchema.safeParse(raw);
    if (res.success) return res.data;
    throw new ConfigValidationError(res.error.issues.map(i => `${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`), source);
}

export function providerKeyEnvName(providerId: string): string {
    return `JARVIS_PROVIDER_${providerId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
}

/** Split "<providerId>/<modelId>" against known provider ids; bare names return providerId undefined. */
export function parseModelRef(ref: string, providerIds: Iterable<string>): { providerId?: string; model: string } {
    const i = ref.indexOf("/");
    if (i > 0) {
        const pid = ref.slice(0, i);
        for (const id of providerIds) if (id === pid) return { providerId: pid, model: ref.slice(i + 1) };
    }
    return { model: ref };
}

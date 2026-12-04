import type {
    ModelInfo, ModelRole, ModelsListResponseMessage, ModelsProvidersResponseMessage, ModelsRolesResponseMessage,
    ModelSelectResponseMessage, ModelsSetRoleResponseMessage, ProviderInfo, RoleAssignments,
} from "../../types/ws";
import type { Permission } from "../../types/auth";
import type { ValidatedClientMessage } from "./Protocol";
import type { ProviderRegistry } from "../../ai/providers/registry";
import type { DiscoveredModel } from "../../ai/providers/types";
import type { JarvisConfig } from "../../config/schema";
import { resolveApiKey } from "../../ai/providers/factory";
import { setRoleAssignment, type AdminOptions } from "../../config/admin";
import Log from "../../Log";

/**
 * Server side of the app's Models UI. Read-only listing, a per-conversation model check and (permission
 * gated) role assignment. Providers and secrets are deliberately CLI-only: nothing here accepts an API
 * key, and no response contains one (see `redact`). Docs: docs/app-models.md.
 */
export interface ModelsApiDeps {
    getRegistry: () => ProviderRegistry;
    /** Re-read the config and rebuild adapters + model metadata after a role change. */
    reload: () => void;
    hasPermission: (apiKeyId: string, permission: Permission) => boolean;
    admin?: AdminOptions;
    env?: Record<string, string | undefined>;
    now?: () => number;
    healthTtlMs?: number;
    discoveryTtlMs?: number;
    discoveryTimeoutMs?: number;
}

export interface ErrorReply { type: "error"; id: string; code: string; message: string; requestId: string }
export type Reply =
    | ModelsProvidersResponseMessage | ModelsListResponseMessage | ModelsRolesResponseMessage
    | ModelSelectResponseMessage | ModelsSetRoleResponseMessage | ErrorReply;

const ROLES: ModelRole[] = ["fast", "deep", "embedding", "subagent"];

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
        p.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
    });
}

export class ModelsApi {
    private health = new Map<string, { at: number; value: ProviderInfo["health"] }>();
    private discovered = new Map<string, { at: number; models: DiscoveredModel[] }>();
    private readonly now: () => number;

    constructor(private deps: ModelsApiDeps) {
        this.now = deps.now ?? Date.now;
    }

    private get env() { return this.deps.env ?? process.env; }
    private get registry(): ProviderRegistry { return this.deps.getRegistry(); }

    /** Strip anything that looks like a credential, including the literal values of every configured key. */
    redact(text: string): string {
        let out = text;
        for (const p of this.registry.config.providers) {
            const key = resolveApiKey(p, this.env);
            if (key && key.length >= 6) out = out.split(key).join("[redacted]");
        }
        return out
            .replace(/\b(sk|jvs|pk|rk)[-_][A-Za-z0-9_\-]{8,}/g, "[redacted]")
            .replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [redacted]")
            .replace(/([?&](?:api[_-]?key|key|token|access_token)=)[^&\s"']+/gi, "$1[redacted]")
            .replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, "//[redacted]@")
            .slice(0, 300);
    }

    /** Returns the reply for a models message, or null if `message` isn't one of ours. */
    async handle(message: ValidatedClientMessage, apiKeyId: string): Promise<Reply | null> {
        switch (message.type) {
            case "models_providers":
                if (!this.deps.hasPermission(apiKeyId, "chat:send")) return this.denied(message.id, "models_providers_response");
                return this.providers(message.id, !!message.refresh);
            case "models_list":
                if (!this.deps.hasPermission(apiKeyId, "chat:send")) return this.denied(message.id, "models_list_response");
                return this.models(message.id, message.provider, !!message.refresh);
            case "models_roles":
                if (!this.deps.hasPermission(apiKeyId, "chat:send")) return this.denied(message.id, "models_roles_response");
                return this.roles(message.id, apiKeyId);
            case "model_select":
                if (!this.deps.hasPermission(apiKeyId, "chat:send")) return this.denied(message.id, "model_select_response");
                return this.select(message.id, message.sessionId, message.model);
            case "models_set_role":
                return this.setRole(message.id, apiKeyId, message.role, message.model);
            default:
                return null;
        }
    }

    private denied(requestId: string, _type: string): Reply {
        return { type: "error", id: crypto.randomUUID(), code: "PERMISSION_DENIED", message: "This API key is not allowed to use models.", requestId };
    }

    // ── providers ──────────────────────────────────────────────────────────────

    private async probe(id: string, force: boolean): Promise<ProviderInfo["health"]> {
        const cfg = this.registry.config.providers.find(p => p.id === id)!;
        if (!cfg.enabled) return { state: "disabled" };
        const ttl = this.deps.healthTtlMs ?? 30_000;
        const hit = this.health.get(id);
        if (!force && hit && this.now() - hit.at < ttl) return hit.value;
        let value: ProviderInfo["health"];
        const checkedAt = this.now();
        try {
            const r = await withTimeout(this.registry.getAdapter(id).testConnection(), this.deps.discoveryTimeoutMs ?? 8000);
            value = r.ok
                ? { state: "ok", latencyMs: r.latencyMs, modelCount: r.modelCount, checkedAt }
                : { state: "down", latencyMs: r.latencyMs, error: this.redact(r.error ?? "connection failed"), checkedAt };
        } catch (err: any) {
            value = { state: "down", error: this.redact(String(err?.message ?? err)), checkedAt };
        }
        this.health.set(id, { at: checkedAt, value });
        return value;
    }

    private endpoint(url?: string): string | undefined {
        if (!url) return undefined;
        try { return new URL(url).origin; } catch { return undefined; }
    }

    async providers(requestId: string, refresh: boolean): Promise<ModelsProvidersResponseMessage> {
        const reg = this.registry;
        const providers = await Promise.all(reg.config.providers.map(async (p): Promise<ProviderInfo> => ({
            id: p.id,
            type: p.type,
            enabled: p.enabled,
            isDefault: p.id === reg.defaultProviderId,
            keyConfigured: !!resolveApiKey(p, this.env),
            endpoint: this.endpoint(p.baseUrl),
            health: await this.probe(p.id, refresh),
        })));
        return { type: "models_providers_response", id: crypto.randomUUID(), requestId, providers };
    }

    // ── models ─────────────────────────────────────────────────────────────────

    private async discover(providerId: string, force: boolean): Promise<DiscoveredModel[]> {
        const ttl = this.deps.discoveryTtlMs ?? 60_000;
        const hit = this.discovered.get(providerId);
        if (!force && hit && this.now() - hit.at < ttl) return hit.models;
        const models = await withTimeout(this.registry.getAdapter(providerId).listModels(), this.deps.discoveryTimeoutMs ?? 8000);
        this.discovered.set(providerId, { at: this.now(), models });
        return models;
    }

    private collect(cfg: JarvisConfig, onlyProvider?: string): Map<string, ModelInfo> {
        const out = new Map<string, ModelInfo>();
        const add = (info: ModelInfo) => { if (!onlyProvider || info.provider === onlyProvider) out.set(info.ref, info); };
        const reg = this.registry;
        const refToInfo = (ref: string, extra: Partial<ModelInfo> = {}): ModelInfo => {
            const { providerId, model } = reg.split(ref);
            return { ref: `${providerId}/${model}`, provider: providerId, model, displayName: model, kind: "chat", source: "configured", ...extra };
        };
        for (const m of cfg.models) {
            const embedding = m.capabilities?.includes("embedding") && !m.capabilities.includes("chat");
            add(refToInfo(m.ref, {
                alias: m.alias, displayName: m.alias ?? reg.split(m.ref).model, contextWindow: m.contextWindow,
                capabilities: m.capabilities, kind: embedding ? "embedding" : "chat",
            }));
        }
        for (const ref of Object.values(cfg.roles)) {
            if (!ref) continue;
            const info = refToInfo(ref);
            if (!out.has(info.ref)) add(info);
        }
        for (const [providerId, d] of this.discovered) {
            if (!cfg.providers.some(p => p.id === providerId)) continue;
            for (const m of d.models) {
                const ref = `${providerId}/${m.id}`;
                const existing = out.get(ref);
                if (existing) {
                    existing.contextWindow ??= m.contextWindow;
                    if (m.displayName && existing.displayName === existing.model) existing.displayName = m.displayName;
                    if (!existing.capabilities && m.kind !== "chat") existing.kind = m.kind;
                    continue;
                }
                add({ ref, provider: providerId, model: m.id, displayName: m.displayName ?? m.id, contextWindow: m.contextWindow, kind: m.kind, source: "discovered" });
            }
        }
        return out;
    }

    async models(requestId: string, provider: string | undefined, refresh: boolean): Promise<ModelsListResponseMessage> {
        const reg = this.registry;
        const errors: Array<{ provider: string; error: string }> = [];
        if (provider && !reg.config.providers.some(p => p.id === provider)) {
            return { type: "models_list_response", id: crypto.randomUUID(), requestId, models: [], refreshed: false, errors: [{ provider, error: "unknown provider" }] };
        }
        const targets = reg.config.providers.filter(p => p.enabled && (!provider || p.id === provider));
        // Cached discovery results are always merged in; a live call only happens on refresh (or first use).
        const wanted = refresh ? targets : targets.filter(p => this.discovered.has(p.id));
        await Promise.all(wanted.map(async p => {
            try { await this.discover(p.id, refresh); } catch (err: any) {
                errors.push({ provider: p.id, error: this.redact(String(err?.message ?? err)) });
            }
        }));
        const models = [...this.collect(reg.config, provider).values()]
            .sort((a, b) => a.provider.localeCompare(b.provider) || a.displayName.localeCompare(b.displayName));
        return { type: "models_list_response", id: crypto.randomUUID(), requestId, models, refreshed: refresh, ...(errors.length ? { errors } : {}) };
    }

    // ── roles ──────────────────────────────────────────────────────────────────

    private currentRoles(): RoleAssignments {
        const r = this.registry.config.roles;
        return { fast: r.fast, deep: r.deep, ...(r.embedding ? { embedding: r.embedding } : {}), ...(r.subagent ? { subagent: r.subagent } : {}) };
    }

    canEdit(apiKeyId: string): boolean {
        return this.deps.hasPermission(apiKeyId, "config:write") && this.deps.hasPermission(apiKeyId, "models:switch");
    }

    roles(requestId: string, apiKeyId: string): ModelsRolesResponseMessage {
        return { type: "models_roles_response", id: crypto.randomUUID(), requestId, roles: this.currentRoles(), canEdit: this.canEdit(apiKeyId) };
    }

    /** Resolves a ref/alias/bare name to `<provider>/<model>` if it names an enabled provider's known model. */
    private resolveKnown(input: string, strict: boolean): { ref?: string; error?: string } {
        const reg = this.registry;
        const cfg = reg.config;
        const trimmed = input.trim();
        const alias = cfg.models.find(m => m.alias && m.alias === trimmed);
        const { providerId, model } = reg.split(alias ? alias.ref : trimmed);
        const provider = cfg.providers.find(p => p.id === providerId);
        if (!provider) return { error: `unknown provider "${providerId}"` };
        if (!provider.enabled) return { error: `provider "${providerId}" is disabled` };
        if (!model) return { error: "empty model name" };
        const ref = `${providerId}/${model}`;
        if (strict && !this.collect(cfg).has(ref)) return { error: `model "${ref}" is not configured or discovered; refresh the model list first` };
        return { ref };
    }

    select(requestId: string, sessionId: string | undefined, model: string | undefined): ModelSelectResponseMessage {
        const base = { type: "model_select_response" as const, id: crypto.randomUUID(), requestId, ...(sessionId ? { sessionId } : {}) };
        if (!model || !model.trim()) return { ...base, ok: true };
        const r = this.resolveKnown(model, true);
        if (!r.ref) return { ...base, ok: false, error: r.error };
        return { ...base, ok: true, model: r.ref };
    }

    setRole(requestId: string, apiKeyId: string, role: ModelRole, model: string | null): ModelsSetRoleResponseMessage {
        const base = { type: "models_set_role_response" as const, id: crypto.randomUUID(), requestId, restartRequired: false };
        if (!this.canEdit(apiKeyId)) {
            Log.warn("Role change rejected: missing config:write/models:switch", { role });
            return { ...base, ok: false, code: "PERMISSION_DENIED", error: "Changing model roles requires config:write and models:switch." };
        }
        if (!ROLES.includes(role)) return { ...base, ok: false, code: "INVALID", error: `unknown role "${role}"` };
        let ref: string | undefined;
        if (model === null) {
            if (role === "fast" || role === "deep") return { ...base, ok: false, code: "INVALID", error: `The "${role}" role is required.` };
        } else {
            // Admin-level change: any model of an enabled provider is acceptable (discovery may be unavailable).
            const r = this.resolveKnown(model, false);
            if (!r.ref) return { ...base, ok: false, code: "INVALID", error: r.error };
            ref = r.ref;
        }
        try {
            setRoleAssignment(role, ref, this.deps.admin ?? {});
        } catch (err: any) {
            return { ...base, ok: false, code: "INVALID", error: this.redact(String(err?.message ?? err)) };
        }
        try {
            this.deps.reload();
        } catch (err: any) {
            Log.error("Reload after role change failed", err);
            return { ...base, ok: true, restartRequired: true, roles: undefined, error: "Saved, but the in-process reload failed; restart the server to apply." };
        }
        Log.info("Model role changed", { role, model: ref ?? null });
        return { ...base, ok: true, roles: this.currentRoles() };
    }
}

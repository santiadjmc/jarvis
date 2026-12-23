import authService from "../../auth/AuthService";
import { awarenessStore } from "../../awareness/store";
import { createWatcher, removeWatcher, updateWatcher, type WatcherInput, type WriteResult } from "../../awareness/watchers";
import type { WatcherRow } from "../../awareness/types";
import { URGENCY_NAMES } from "../../awareness/types";
import connectionManager from "../../server/ws/ConnectionManager";
import { guardsEnabled, logGuard } from "../../utils/provenance";
import type { ToolContext, ToolResult, ToolSpec } from "../types";

function describe(w: WatcherRow) {
    return {
        id: w.id,
        name: w.name,
        kind: w.kind,
        enabled: w.enabled,
        origin: w.origin,
        urgency: URGENCY_NAMES[w.defaultUrgency],
        maxUrgency: URGENCY_NAMES[w.maxUrgency],
        everySeconds: Math.round(w.intervalMs / 1000),
        status: w.status,
        lastError: w.lastError,
        spec: w.spec,
        actions: w.actions.length,
    };
}

function isOwner(ctx: ToolContext): boolean {
    const apiKeyId = connectionManager.get(ctx.clientId)?.apiKeyId;
    return !!apiKeyId && authService.hasPermission(apiKeyId, "admin:*");
}

function gate(ctx: ToolContext): ToolResult | null {
    if (!isOwner(ctx)) return { success: false, data: null, error: "Only the owner's admin key can change watchers." };
    if (ctx.approved !== true) return { success: false, data: null, error: "Changing watchers needs the owner's explicit approval every time, even in full autonomy." };
    return null;
}

function input(params: Record<string, unknown>): WatcherInput {
    const out: WatcherInput = {};
    if (typeof params.name === "string") out.name = params.name;
    if (typeof params.kind === "string") out.kind = params.kind;
    if (params.spec && typeof params.spec === "object") out.spec = params.spec;
    if (params.rules && typeof params.rules === "object") out.rules = params.rules;
    if (params.urgency !== undefined) out.urgency = params.urgency;
    if (params.max_urgency !== undefined) out.maxUrgency = params.max_urgency;
    if (typeof params.interval_seconds === "number") out.intervalSeconds = params.interval_seconds;
    if (typeof params.cooldown_minutes === "number") out.cooldownMinutes = params.cooldown_minutes;
    if (typeof params.one_shot === "boolean") out.oneShot = params.one_shot;
    if (typeof params.enabled === "boolean") out.enabled = params.enabled;
    if (Array.isArray(params.actions)) out.actions = params.actions;
    if (typeof params.expires === "string" && params.expires.trim()) {
        const at = Date.parse(params.expires);
        if (!Number.isNaN(at)) out.expiresAt = at;
    }
    return out;
}

function finish(result: WriteResult, ctx: ToolContext, verb: string): ToolResult {
    if (!result.ok) return { success: false, data: null, error: result.error };
    logGuard(`watcher ${verb}`, { clientId: ctx.clientId, watcher: result.watcher.id, origin: result.watcher.origin });
    return { success: true, data: { ...describe(result.watcher), ...(result.notes.length ? { notes: result.notes } : {}) } };
}

const PARAMS: Record<string, { type: string; description?: string; enum?: unknown[] }> = {
    name: { type: "string", description: "Short name, e.g. 'Landlord email'." },
    kind: { type: "string", enum: ["http", "port", "ping", "metric", "gmail", "calendar", "github"], description: "What to watch." },
    spec: { type: "object", description: "Kind-specific settings. http: {url, expectStatus?, contains?}; port: {host, port}; ping: {host}; metric: {metric: disk|memory|load, path?, warnAt?, criticalAt?}; gmail: {senders: [addresses or @domains]}; calendar: {leadMinutes, requireLocation?}; github: {repos: ['owner/name']}." },
    urgency: { type: "string", enum: ["log", "digest", "notify", "interrupt"], description: "Default urgency of alerts from this watcher (default notify)." },
    interval_seconds: { type: "number", description: "How often to check, in seconds." },
    cooldown_minutes: { type: "number", description: "Minimum minutes between repeated alerts for the same thing." },
    one_shot: { type: "boolean", description: "Disable the watcher after its first alert." },
    expires: { type: "string", description: "ISO 8601 time after which the watcher stops." },
    enabled: { type: "boolean", description: "Whether the watcher runs." },
};

const watcherList: ToolSpec = {
    name: "watcher_list",
    description: "List the watchers that monitor servers, disk, mail, calendar or CI and raise alerts. Read-only.",
    category: "system",
    requiresApproval: false,
    timeoutMs: 5000,
    parameters: { type: "object", properties: {} },
    async execute(): Promise<ToolResult> {
        return { success: true, data: { watchers: awarenessStore().listWatchers().map(describe) } };
    },
};

const watcherCreate: ToolSpec = {
    name: "watcher_create",
    description: "Create a watcher that monitors something in the background and raises an alert when a fixed rule matches. The owner is always asked to approve, in every autonomy level. Watchers cannot be given actions or the critical flag from here.",
    category: "schedule",
    requiresApproval: true,
    alwaysAsk: true,
    timeoutMs: 10000,
    parameters: { type: "object", properties: { ...PARAMS }, required: ["name", "kind"] },
    async execute(params: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
        const blocked = gate(ctx);
        if (blocked) return blocked;
        const tainted = !!ctx.provenance?.tainted && guardsEnabled();
        const result = createWatcher(awarenessStore(), { ...input(params), actions: undefined }, {
            origin: tainted ? "external" : "user",
            originSources: tainted ? ctx.provenance?.sources ?? [] : [],
            allowCritical: false,
        });
        return finish(result, ctx, "created");
    },
};

const watcherUpdate: ToolSpec = {
    name: "watcher_update",
    description: "Change an existing watcher (settings, urgency, interval, enabled). The owner is always asked to approve, in every autonomy level.",
    category: "schedule",
    requiresApproval: true,
    alwaysAsk: true,
    timeoutMs: 10000,
    parameters: { type: "object", properties: { id: { type: "string", description: "Watcher id or name." }, ...PARAMS }, required: ["id"] },
    async execute(params: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
        const blocked = gate(ctx);
        if (blocked) return blocked;
        const ref = typeof params.id === "string" ? params.id : "";
        if (!ref) return { success: false, data: null, error: "id is required" };
        const { kind: _kind, ...rest } = input(params);
        const tainted = !!ctx.provenance?.tainted && guardsEnabled();
        const result = updateWatcher(awarenessStore(), ref, { ...rest, actions: undefined }, {
            origin: tainted ? "external" : "user",
            originSources: tainted ? ctx.provenance?.sources ?? [] : [],
            allowCritical: false,
        });
        return finish(result, ctx, "updated");
    },
};

const watcherRemove: ToolSpec = {
    name: "watcher_remove",
    description: "Delete a watcher. The owner is always asked to approve, in every autonomy level. Built-in watchers can only be disabled.",
    category: "schedule",
    requiresApproval: true,
    alwaysAsk: true,
    timeoutMs: 10000,
    parameters: { type: "object", properties: { id: { type: "string", description: "Watcher id or name." } }, required: ["id"] },
    async execute(params: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
        const blocked = gate(ctx);
        if (blocked) return blocked;
        const ref = typeof params.id === "string" ? params.id : "";
        if (!ref) return { success: false, data: null, error: "id is required" };
        const result = removeWatcher(awarenessStore(), ref);
        if (!result.ok) return { success: false, data: null, error: result.error };
        logGuard("watcher removed", { clientId: ctx.clientId, watcher: result.watcher.id });
        return { success: true, data: { removed: result.watcher.id, name: result.watcher.name } };
    },
};

const watcherTools: ToolSpec[] = [watcherList, watcherCreate, watcherUpdate, watcherRemove];
export default watcherTools;

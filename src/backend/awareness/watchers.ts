import { taintedTaskLimits } from "../utils/provenance";
import { loadSettings } from "./settings";
import { ActionsSchema, KIND_INFO, RulesSchema, isWatcherKind, parseSpec, specIncomplete } from "./specs";
import type { AwarenessStore, WatcherPatch } from "./store";
import { clean } from "./text";
import { WATCHER_KINDS, parseUrgency, type Urgency, type WatcherAction, type WatcherOrigin, type WatcherRow } from "./types";
import { isBuiltin } from "./builtins";

export interface WatcherInput {
    name?: string;
    kind?: string;
    spec?: unknown;
    rules?: unknown;
    intervalSeconds?: number;
    urgency?: unknown;
    maxUrgency?: unknown;
    cooldownMinutes?: number;
    oneShot?: boolean;
    expiresAt?: number | null;
    actions?: unknown;
    critical?: boolean;
    enabled?: boolean;
}

export interface WriteContext {
    origin: WatcherOrigin;
    originSources?: string[];
    allowCritical: boolean;
    now?: number;
}

export type WriteResult = { ok: true; watcher: WatcherRow; notes: string[] } | { ok: false; error: string };

const MAX_NAME = 80;

function fail(error: string): WriteResult {
    return { ok: false, error };
}

function parseActions(raw: unknown): { ok: true; actions: WatcherAction[] } | { ok: false; error: string } {
    const parsed = ActionsSchema.safeParse(raw ?? []);
    if (!parsed.success) return { ok: false, error: `actions: ${parsed.error.issues.map(i => i.message).join("; ")}` };
    return { ok: true, actions: parsed.data as WatcherAction[] };
}

interface Resolved {
    name: string;
    kind: WatcherRow["kind"];
    spec: Record<string, any>;
    rules: Record<string, unknown>;
    intervalMs: number;
    defaultUrgency: Urgency;
    maxUrgency: Urgency;
    cooldownMs: number;
    oneShot: boolean;
    expiresAt: number | null;
    actions: WatcherAction[];
    breakQuiet: boolean;
    enabled: boolean;
    notes: string[];
}

function resolve(base: WatcherRow | null, input: WatcherInput, ctx: WriteContext): { ok: true; value: Resolved } | { ok: false; error: string } {
    const notes: string[] = [];
    const kind = base?.kind ?? input.kind;
    if (!isWatcherKind(kind)) return { ok: false, error: `kind must be one of ${WATCHER_KINDS.join(", ")}` };
    const name = clean(input.name ?? base?.name ?? "", MAX_NAME);
    if (!name) return { ok: false, error: "a name is required" };
    const rawSpec = input.spec !== undefined ? { ...(base?.spec ?? {}), ...(input.spec as object) } : (base?.spec ?? {});
    const spec = parseSpec(kind, rawSpec);
    if (!spec.ok) return { ok: false, error: spec.error };
    const rulesParsed = RulesSchema.safeParse(input.rules ?? base?.rules ?? {});
    if (!rulesParsed.success) return { ok: false, error: `rules: ${rulesParsed.error.issues.map(i => i.message).join("; ")}` };
    const info = KIND_INFO[kind];
    const external = ctx.origin === "external";
    const limits = taintedTaskLimits();
    let intervalMs = input.intervalSeconds !== undefined ? Math.round(input.intervalSeconds * 1000) : (base?.intervalMs ?? info.defaultIntervalMs);
    if (!Number.isFinite(intervalMs) || intervalMs < info.minIntervalMs) return { ok: false, error: `interval must be at least ${info.minIntervalMs / 1000} seconds for ${kind} watchers` };
    if (external && intervalMs < limits.minIntervalMs) {
        intervalMs = limits.minIntervalMs;
        notes.push(`interval raised to ${limits.minIntervalMs / 60000} minutes because this was created from external content`);
    }
    let defaultUrgency = input.urgency !== undefined ? parseUrgency(input.urgency) : base?.defaultUrgency;
    if (defaultUrgency === undefined) {
        if (input.urgency !== undefined) return { ok: false, error: "urgency must be log, digest, notify or interrupt" };
        defaultUrgency = 2;
    }
    let maxUrgency = input.maxUrgency !== undefined ? parseUrgency(input.maxUrgency) : base?.maxUrgency;
    if (maxUrgency === undefined) {
        if (input.maxUrgency !== undefined) return { ok: false, error: "maxUrgency must be log, digest, notify or interrupt" };
        maxUrgency = Math.max(defaultUrgency, 2) as Urgency;
    }
    if (defaultUrgency > maxUrgency) maxUrgency = defaultUrgency;
    const byKind = (rulesParsed.data.byKind ?? {}) as Record<string, number>;
    const highest = Math.max(maxUrgency, ...Object.values(byKind));
    if (external && highest > 2) {
        defaultUrgency = Math.min(defaultUrgency, 2) as Urgency;
        maxUrgency = Math.min(maxUrgency, 2) as Urgency;
        for (const k of Object.keys(byKind)) byKind[k] = Math.min(byKind[k], 2);
        notes.push("urgency capped at notify because this was created from external content");
    }
    const rules = { ...rulesParsed.data, ...(rulesParsed.data.byKind ? { byKind } : {}) };
    let actions = base?.actions ?? [];
    if (input.actions !== undefined) {
        const parsed = parseActions(input.actions);
        if (!parsed.ok) return parsed;
        actions = parsed.actions;
    }
    if (external && actions.length > 0) {
        actions = [];
        notes.push("actions dropped because this was created from external content");
    }
    let breakQuiet = base?.breakQuiet ?? false;
    if (input.critical !== undefined) {
        if (input.critical && !ctx.allowCritical) return { ok: false, error: "critical watchers (interrupts that break quiet hours) can only be set by the owner from the CLI" };
        breakQuiet = input.critical;
    }
    if (breakQuiet && maxUrgency < 3) maxUrgency = 3;
    const cooldownMs = input.cooldownMinutes !== undefined ? Math.max(0, Math.round(input.cooldownMinutes * 60_000)) : (base?.cooldownMs ?? 15 * 60_000);
    return {
        ok: true,
        value: {
            name, kind, spec: spec.spec, rules, intervalMs, defaultUrgency, maxUrgency, cooldownMs,
            oneShot: input.oneShot ?? base?.oneShot ?? false,
            expiresAt: input.expiresAt !== undefined ? input.expiresAt : (base?.expiresAt ?? null),
            actions, breakQuiet, enabled: input.enabled ?? base?.enabled ?? true, notes,
        },
    };
}

export function createWatcher(store: AwarenessStore, input: WatcherInput, ctx: WriteContext): WriteResult {
    const settings = loadSettings();
    if (store.countWatchers() >= settings.maxWatchers) return fail(`watcher limit reached (${settings.maxWatchers}); remove one first`);
    if (ctx.origin === "external") {
        const limits = taintedTaskLimits();
        if (store.countExternalWatchers() >= limits.maxTasks) return fail(`${store.countExternalWatchers()} watcher(s) created from external content already exist (max ${limits.maxTasks})`);
    }
    const resolved = resolve(null, input, ctx);
    if (!resolved.ok) return fail(resolved.error);
    const v = resolved.value;
    if (v.enabled) {
        const missing = specIncomplete(v.kind, v.spec, v.rules);
        if (missing) return fail(`${v.name}: ${missing}`);
    }
    const watcher = store.insertWatcher({
        name: v.name, kind: v.kind, spec: v.spec, rules: v.rules, origin: ctx.origin, originSources: ctx.originSources ?? [],
        defaultUrgency: v.defaultUrgency, maxUrgency: v.maxUrgency, breakQuiet: v.breakQuiet, intervalMs: v.intervalMs, cooldownMs: v.cooldownMs,
        oneShot: v.oneShot, expiresAt: v.expiresAt, actions: v.actions, enabled: v.enabled,
    }, ctx.now);
    return { ok: true, watcher, notes: v.notes };
}

export function updateWatcher(store: AwarenessStore, ref: string, input: WatcherInput, ctx: WriteContext): WriteResult {
    const base = store.findWatcher(ref);
    if (!base) return fail(`no watcher matches "${ref}"`);
    if (isBuiltin(base.id) && (input.kind !== undefined || input.actions !== undefined || (input.critical !== undefined && !ctx.allowCritical))) {
        return fail("built-in watchers can be tuned (spec, interval, urgency) but not given actions or a different kind");
    }
    const resolved = resolve(base, input, { ...ctx, origin: base.origin === "external" ? "external" : ctx.origin });
    if (!resolved.ok) return fail(resolved.error);
    const v = resolved.value;
    if (v.enabled) {
        const missing = specIncomplete(v.kind, v.spec, v.rules);
        if (missing) return fail(`${v.name}: ${missing}`);
    }
    const patch: WatcherPatch = {
        name: v.name, spec: v.spec, rules: v.rules, intervalMs: v.intervalMs, defaultUrgency: v.defaultUrgency, maxUrgency: v.maxUrgency, cooldownMs: v.cooldownMs,
        oneShot: v.oneShot, expiresAt: v.expiresAt, actions: v.actions, breakQuiet: v.breakQuiet, enabled: v.enabled,
    };
    const updated = store.updateWatcher(base.id, patch, ctx.now);
    return { ok: true, watcher: updated!, notes: v.notes };
}

export function setEnabled(store: AwarenessStore, ref: string, enabled: boolean, now?: number): WriteResult {
    const base = store.findWatcher(ref);
    if (!base) return fail(`no watcher matches "${ref}"`);
    if (enabled) {
        const missing = specIncomplete(base.kind, base.spec, base.rules);
        if (missing) return fail(`${base.name}: ${missing}`);
    }
    const updated = store.updateWatcher(base.id, { enabled }, now);
    return { ok: true, watcher: updated!, notes: [] };
}

export function removeWatcher(store: AwarenessStore, ref: string): { ok: true; watcher: WatcherRow } | { ok: false; error: string } {
    const base = store.findWatcher(ref);
    if (!base) return { ok: false, error: `no watcher matches "${ref}"` };
    if (isBuiltin(base.id)) return { ok: false, error: `${base.name} is built in; disable it instead of removing it` };
    store.deleteWatcher(base.id);
    return { ok: true, watcher: base };
}

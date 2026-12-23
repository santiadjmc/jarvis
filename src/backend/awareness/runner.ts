import Log from "../Log";
import { ADAPTERS, type Adapter } from "./adapters";
import type { AdapterDeps } from "./adapters/deps";
import { AlertManager, OWNER } from "./manager";
import { KIND_INFO, parseSpec } from "./specs";
import type { AwarenessStore } from "./store";
import { clean } from "./text";
import type { NewEvent, WatcherRow } from "./types";

const MAX_BACKOFF_MS = 30 * 60_000;
const BROKEN_AFTER = 3;
const DAY = 86_400_000;

export interface RunnerOptions {
    store: AwarenessStore;
    manager: AlertManager;
    deps: AdapterDeps;
    now?: () => number;
    concurrency?: number;
    timeoutMs?: number;
    random?: () => number;
    adapters?: Partial<Record<string, Adapter>>;
    eventRetentionMs?: number;
    alertRetentionMs?: number;
}

export interface DryRun {
    events: NewEvent[];
    error?: string;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`check timed out after ${Math.round(ms / 1000)}s`)), ms);
        promise.then(v => { clearTimeout(timer); resolve(v); }, e => { clearTimeout(timer); reject(e); });
    });
}

export class SourceRunner {
    private readonly store: AwarenessStore;
    private readonly manager: AlertManager;
    private readonly deps: AdapterDeps;
    private readonly now: () => number;
    private readonly concurrency: number;
    private readonly timeoutMs: number;
    private readonly random: () => number;
    private readonly adapters: Partial<Record<string, Adapter>>;
    private readonly eventRetentionMs: number;
    private readonly alertRetentionMs: number;
    private readonly inflight = new Set<string>();
    private lastMaintenance = 0;

    constructor(opts: RunnerOptions) {
        this.store = opts.store;
        this.manager = opts.manager;
        this.deps = opts.deps;
        this.now = opts.now ?? Date.now;
        this.concurrency = opts.concurrency ?? 4;
        this.timeoutMs = opts.timeoutMs ?? 30_000;
        this.random = opts.random ?? Math.random;
        this.adapters = opts.adapters ?? ADAPTERS;
        this.eventRetentionMs = opts.eventRetentionMs ?? 14 * DAY;
        this.alertRetentionMs = opts.alertRetentionMs ?? 30 * DAY;
    }

    get running(): number {
        return this.inflight.size;
    }

    async tick(): Promise<number> {
        const now = this.now();
        this.maintain(now);
        const slots = this.concurrency - this.inflight.size;
        if (slots <= 0) return 0;
        const due = this.store.dueWatchers(now, slots + this.inflight.size).filter(w => !this.inflight.has(w.id)).slice(0, slots);
        await Promise.all(due.map(w => this.runOne(w)));
        return due.length;
    }

    private maintain(now: number): void {
        if (now - this.lastMaintenance < 3_600_000) return;
        this.lastMaintenance = now;
        try {
            this.store.pruneEvents(now - this.eventRetentionMs);
            this.store.pruneAlerts(now - this.alertRetentionMs);
        } catch (err: any) {
            Log.warn("Awareness retention sweep failed", { error: err?.message ?? String(err) });
        }
    }

    private nextDelay(w: WatcherRow, delayMs: number | undefined): number {
        const base = Math.max(1000, delayMs ?? w.intervalMs);
        const jitter = delayMs === undefined ? base * 0.05 * (this.random() * 2 - 1) : 0;
        return Math.round(base + jitter);
    }

    async runOne(watcher: WatcherRow): Promise<void> {
        if (this.inflight.has(watcher.id)) return;
        this.inflight.add(watcher.id);
        const now = this.now();
        try {
            if (watcher.expiresAt !== null && watcher.expiresAt <= now) {
                this.store.disableWatcher(watcher.id, now);
                return;
            }
            const parsed = parseSpec(watcher.kind, watcher.spec);
            if (!parsed.ok) throw new Error(`invalid spec: ${parsed.error}`);
            const adapter = this.adapters[watcher.kind];
            if (!adapter) throw new Error(`no adapter for ${watcher.kind}`);
            const result = await withTimeout(adapter({ ...watcher, spec: parsed.spec }, this.deps), this.timeoutMs);
            const fresh = this.store.getWatcher(watcher.id);
            if (!fresh || !fresh.enabled) return;
            this.manager.ingest(fresh, result.events);
            if (watcher.consecutiveFailures >= BROKEN_AFTER) {
                this.manager.raiseSystem(fresh, "watcher.working", `broken:${watcher.id}`, { name: watcher.name }, true);
            }
            this.store.recordRun(watcher.id, { cursor: result.cursor, nextRunAt: this.now() + this.nextDelay(fresh, result.delayMs), now });
        } catch (err: any) {
            const failures = watcher.consecutiveFailures + 1;
            const message = clean(err?.message ?? String(err), 300);
            const backoff = Math.min(MAX_BACKOFF_MS, watcher.intervalMs * 2 ** Math.min(failures, 8));
            try {
                if (this.store.getWatcher(watcher.id)) {
                    this.store.recordFailure(watcher.id, { error: message, nextRunAt: now + backoff, now, failures });
                    if (failures === BROKEN_AFTER) this.manager.raiseSystem(watcher, "watcher.broken", `broken:${watcher.id}`, { name: watcher.name, detail: message });
                }
            } catch (inner: any) {
                Log.warn("Recording a watcher failure failed", { watcher: watcher.id, error: inner?.message ?? String(inner) });
            }
            Log.warn("Watcher check failed", { watcher: watcher.name, kind: watcher.kind, failures, error: message });
        } finally {
            this.inflight.delete(watcher.id);
        }
    }

    async dryRun(watcher: WatcherRow): Promise<DryRun> {
        const parsed = parseSpec(watcher.kind, watcher.spec);
        if (!parsed.ok) return { events: [], error: `invalid spec: ${parsed.error}` };
        const spec = { ...parsed.spec };
        if ("strikes" in spec) spec.strikes = 1;
        if ("recoverStrikes" in spec) spec.recoverStrikes = 1;
        const adapter = this.adapters[watcher.kind];
        if (!adapter) return { events: [], error: `no adapter for ${watcher.kind}` };
        try {
            const result = await withTimeout(adapter({ ...watcher, spec, cursor: null }, this.deps), this.timeoutMs);
            return { events: result.events };
        } catch (err: any) {
            return { events: [], error: clean(err?.message ?? String(err), 300) };
        }
    }
}

export { OWNER, KIND_INFO };

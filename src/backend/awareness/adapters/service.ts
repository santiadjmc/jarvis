import { clean } from "../text";
import type { NewEvent, WatcherRow } from "../types";
import { stepHealth, type HealthCursor } from "./health";
import type { AdapterDeps } from "./deps";

export interface ServiceCheck {
    ok: boolean;
    detail: string;
}

export function serviceKey(watcher: WatcherRow): string {
    return `svc:${watcher.id}`;
}

export async function runServiceCheck(
    watcher: WatcherRow,
    deps: AdapterDeps,
    source: string,
    target: { host?: string; port?: number; url?: string },
    check: () => Promise<ServiceCheck>,
): Promise<{ events: NewEvent[]; cursor: HealthCursor }> {
    const now = deps.now();
    let result: ServiceCheck;
    try {
        result = await check();
    } catch (err: any) {
        result = { ok: false, detail: clean(err?.message ?? "check failed", 120) };
    }
    const spec = watcher.spec;
    const step = stepHealth(watcher.cursor as HealthCursor | null, result.ok, { strikes: spec.strikes ?? 3, recoverStrikes: spec.recoverStrikes ?? 2 }, now);
    const events: NewEvent[] = [];
    const key = serviceKey(watcher);
    const facts: Record<string, string | number | boolean> = { name: watcher.name };
    if (target.host) facts.host = target.host;
    if (target.port) facts.port = target.port;
    if (target.url) facts.url = target.url;
    if (step.transition === "down") {
        events.push({
            source, kind: "service.down", dedupeKey: `${key}:down:${step.cursor.seq}`, occurredAt: now,
            subject: `${watcher.name} is down`, facts: { ...facts, failures: step.cursor.fails, detail: result.detail },
            untrusted: false, taintSources: [], severityHint: 3, alertKey: key,
        });
    } else if (step.transition === "recovered") {
        const since = (watcher.cursor as HealthCursor | null)?.downSince ?? null;
        events.push({
            source, kind: "service.recovered", dedupeKey: `${key}:up:${step.cursor.seq}`, occurredAt: now,
            subject: `${watcher.name} is back`, facts: { ...facts, ...(since ? { downForMs: now - since } : {}) },
            untrusted: false, taintSources: [], severityHint: 2, alertKey: key, resolves: true,
        });
        step.cursor.downSince = null;
    }
    return { events, cursor: step.cursor };
}

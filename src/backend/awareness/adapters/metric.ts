import type { NewEvent, PollResult, WatcherRow } from "../types";
import type { AdapterDeps } from "./deps";

interface MetricCursor {
    level: 0 | 1 | 2;
    seq: number;
}

export async function measure(spec: Record<string, any>, deps: AdapterDeps): Promise<{ percent: number; extra: Record<string, string | number> }> {
    if (spec.metric === "disk") {
        const path = spec.path ?? (process.platform === "win32" ? "C:\\" : "/");
        const s = await deps.statfs(path);
        if (!s.blocks) throw new Error(`could not read disk stats for ${path}`);
        const percent = ((s.blocks - s.available) / s.blocks) * 100;
        const freeGb = Math.round(((s.available * s.blockSize) / 1_073_741_824) * 10) / 10;
        return { percent, extra: { path, freeGb } };
    }
    if (spec.metric === "memory") {
        const m = deps.memory();
        return { percent: ((m.total - m.available) / m.total) * 100, extra: {} };
    }
    const l = deps.loadAverage();
    return { percent: (l.one / l.cpus) * 100, extra: {} };
}

export async function pollMetric(watcher: WatcherRow, deps: AdapterDeps): Promise<PollResult> {
    const spec = watcher.spec;
    const now = deps.now();
    const { percent, extra } = await measure(spec, deps);
    const previous: MetricCursor = { level: 0, seq: 0, ...(watcher.cursor ?? {}) };
    let level = previous.level;
    if (level === 0) {
        if (percent >= spec.criticalAt) level = 2;
        else if (percent >= spec.warnAt) level = 1;
    } else if (level === 1) {
        if (percent >= spec.criticalAt) level = 2;
        else if (percent < spec.warnAt - spec.hysteresis) level = 0;
    } else if (percent < spec.warnAt - spec.hysteresis) {
        level = 0;
    } else if (percent < spec.criticalAt - spec.hysteresis) {
        level = 1;
    }
    const events: NewEvent[] = [];
    const key = `metric:${watcher.id}`;
    const rounded = Math.round(percent * 10) / 10;
    const facts = { metric: spec.metric as string, percent: rounded, ...extra };
    const seq = level === previous.level ? previous.seq : previous.seq + 1;
    if (level > previous.level) {
        events.push({
            source: "metric", kind: level === 2 ? "metric.critical" : "metric.high", dedupeKey: `${key}:t${seq}`, occurredAt: now,
            subject: `${spec.metric} at ${Math.round(percent)}%`, facts, untrusted: false, taintSources: [], severityHint: level === 2 ? 3 : 2, alertKey: key,
        });
    } else if (level === 0 && previous.level > 0) {
        events.push({
            source: "metric", kind: "metric.recovered", dedupeKey: `${key}:t${seq}`, occurredAt: now,
            subject: `${spec.metric} back to normal`, facts, untrusted: false, taintSources: [], severityHint: 2, alertKey: key, resolves: true,
        });
    }
    return { events, cursor: { level, seq } satisfies MetricCursor };
}

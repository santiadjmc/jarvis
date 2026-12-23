import { clean } from "../text";
import type { NewEvent, PollResult, WatcherRow } from "../types";
import type { AdapterDeps } from "./deps";

interface CachedEvent {
    id: string;
    title: string;
    startMs: number;
    location: string;
}

interface CalendarCursor {
    events: CachedEvent[];
    fired: Record<string, number>;
}

export async function pollCalendar(watcher: WatcherRow, deps: AdapterDeps): Promise<PollResult> {
    const spec = watcher.spec;
    const now = deps.now();
    const previous = (watcher.cursor ?? { events: [], fired: {} }) as CalendarCursor;
    const api = await deps.calendar();
    const items = await api.list(spec.calendarId, new Date(now).toISOString(), new Date(now + spec.lookaheadHours * 3_600_000).toISOString());
    const upcoming: CachedEvent[] = [];
    for (const item of items) {
        if (item.cancelled || item.startMs === null || item.startMs <= now || !item.id) continue;
        if (spec.requireLocation && !item.location.trim()) continue;
        upcoming.push({ id: item.id, title: clean(item.title, 120), startMs: item.startMs, location: clean(item.location, 120) });
    }
    const lead = spec.leadMinutes * 60_000;
    const fired: Record<string, number> = {};
    for (const [id, start] of Object.entries(previous.fired ?? {})) if (upcoming.some(e => e.id === id && e.startMs === start)) fired[id] = start;
    const events: NewEvent[] = [];
    let nextAt = Infinity;
    for (const e of upcoming) {
        const leaveAt = e.startMs - lead;
        if (fired[e.id] === e.startMs) continue;
        if (leaveAt <= now) {
            fired[e.id] = e.startMs;
            events.push({
                source: "calendar", kind: "calendar.leave_now", dedupeKey: `cal:${e.id}:${e.startMs}`, occurredAt: now,
                subject: e.title || "Upcoming event",
                facts: { title: e.title, startsAt: e.startMs, minutesUntil: Math.max(0, Math.round((e.startMs - now) / 60_000)), location: e.location },
                untrusted: true, taintSources: ["calendar"], severityHint: 3, alertKey: `cal:${e.id}`,
            });
        } else {
            nextAt = Math.min(nextAt, leaveAt);
        }
    }
    const delayMs = Number.isFinite(nextAt) ? Math.max(1000, Math.min(watcher.intervalMs, nextAt - now)) : undefined;
    return { events, cursor: { events: upcoming, fired } satisfies CalendarCursor, delayMs };
}

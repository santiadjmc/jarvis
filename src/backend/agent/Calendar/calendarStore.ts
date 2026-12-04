import { repos } from "../../db/repositories";
import type { EventRecord } from "../../db/simpleRepositories";

export type CalendarEvent = EventRecord;

const MAX_EVENTS = 1000;

export function addEvent(title: string, startAt: number, opts: { endAt?: number | null; location?: string | null; description?: string | null } = {}): CalendarEvent {
    const { calendar } = repos();
    const event = calendar.insert({
        title,
        description: opts.description ?? null,
        location: opts.location ?? null,
        startAt,
        endAt: opts.endAt ?? null,
    });
    calendar.trim(MAX_EVENTS);
    return event;
}

export function listEvents(fromMs: number, toMs: number): CalendarEvent[] {
    return repos().calendar.range(fromMs, toMs);
}

export function removeEvent(id: string): boolean {
    return repos().calendar.remove(id);
}

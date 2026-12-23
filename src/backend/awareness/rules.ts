import type { Predicate, RuleSet, StoredEvent, NewEvent, Urgency, WatcherRow } from "./types";

function compare(actual: unknown, p: Predicate): boolean {
    if (actual === undefined) return p.op === "neq";
    switch (p.op) {
        case "eq": return String(actual).toLowerCase() === String(p.value).toLowerCase();
        case "neq": return String(actual).toLowerCase() !== String(p.value).toLowerCase();
        case "contains": return String(actual).toLowerCase().includes(String(p.value).toLowerCase());
        case "in": return Array.isArray(p.value) && p.value.some(v => String(v).toLowerCase() === String(actual).toLowerCase());
        case "regex": {
            try {
                return new RegExp(String(p.value), "i").test(String(actual).slice(0, 500));
            } catch {
                return false;
            }
        }
        case "gt": return Number(actual) > Number(p.value);
        case "gte": return Number(actual) >= Number(p.value);
        case "lt": return Number(actual) < Number(p.value);
        case "lte": return Number(actual) <= Number(p.value);
    }
}

export function matchesRules(rules: RuleSet, facts: Record<string, unknown>): boolean {
    const all = rules.match?.all ?? [];
    const any = rules.match?.any ?? [];
    if (!all.every(p => compare(facts[p.fact], p))) return false;
    if (any.length > 0 && !any.some(p => compare(facts[p.fact], p))) return false;
    return true;
}

export interface Verdict {
    pass: boolean;
    urgency: Urgency;
    alertKey: string;
    resolves: boolean;
    reason: string;
}

export function clampUrgency(value: number, max: number): Urgency {
    return Math.max(0, Math.min(3, Math.min(max, Math.round(value)))) as Urgency;
}

export function evaluate(watcher: WatcherRow, event: NewEvent | StoredEvent): Verdict {
    const alertKey = event.alertKey ?? `${watcher.id}:${event.kind}`;
    const resolves = event.resolves === true;
    const facts = event.facts as Record<string, unknown>;
    if (!resolves && !matchesRules(watcher.rules, facts)) {
        return { pass: false, urgency: 0, alertKey, resolves, reason: "no rule matched" };
    }
    const mapped = watcher.rules.byKind?.[event.kind];
    const base = mapped ?? event.severityHint ?? watcher.defaultUrgency;
    const urgency = clampUrgency(base, watcher.maxUrgency);
    const reason = mapped !== undefined ? `rule byKind ${event.kind}=${mapped}` : event.severityHint !== undefined ? `adapter severity ${event.severityHint}` : `default urgency ${watcher.defaultUrgency}`;
    return { pass: true, urgency, alertKey, resolves, reason };
}

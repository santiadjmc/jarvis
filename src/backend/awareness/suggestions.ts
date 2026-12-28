import type { AutoActSettings } from "./settings";
import type { NewEvent, Suggestion, WatcherRow } from "./types";

const MAX_SUGGESTIONS = 5;

function stable(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
    if (value && typeof value === "object") {
        const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}

export function normalizeSuggestions(raw: unknown): Suggestion[] {
    if (!Array.isArray(raw)) return [];
    const out: Suggestion[] = [];
    for (const item of raw) {
        if (out.length >= MAX_SUGGESTIONS) break;
        if (!item || typeof item !== "object") continue;
        const r = item as Record<string, unknown>;
        if (typeof r.tool !== "string" || !/^[a-z0-9_.:-]{1,64}$/i.test(r.tool)) continue;
        if (typeof r.label !== "string" || !r.label.trim()) continue;
        const params = r.params && typeof r.params === "object" && !Array.isArray(r.params) ? (JSON.parse(JSON.stringify(r.params)) as Record<string, unknown>) : {};
        out.push({ id: `s${out.length + 1}`, label: r.label.trim().slice(0, 80), tool: r.tool, params });
    }
    return out;
}

export function suggestionsFor(watcher: WatcherRow, event: Pick<NewEvent, "suggestions" | "untrusted">): Suggestion[] {
    const fromEvent = !event.untrusted && Array.isArray(event.suggestions) ? event.suggestions : [];
    const fromWatcher = watcher.origin === "external" ? [] : Array.isArray(watcher.spec.suggestions) ? (watcher.spec.suggestions as unknown[]) : [];
    return normalizeSuggestions([...fromEvent, ...fromWatcher]);
}

export interface AutoActContext {
    critical: boolean;
    trusted: boolean;
    watcherId: string | null;
    kind: string;
}

export function autoActAllowed(settings: AutoActSettings, ctx: AutoActContext, suggestion: Suggestion): boolean {
    if (!settings.enabled || !ctx.critical || !ctx.trusted) return false;
    return settings.allow.some(rule =>
        rule.kind.toLowerCase() === ctx.kind.toLowerCase()
        && rule.tool === suggestion.tool
        && stable(rule.params) === stable(suggestion.params)
        && (rule.watcherId === undefined || rule.watcherId === ctx.watcherId));
}

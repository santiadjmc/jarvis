import { randomUUID } from "node:crypto";
import Log from "../Log";
import type { AlertRouter } from "./router";
import { inQuietHours, parseClock, type AwarenessSettings } from "./settings";
import type { AwarenessStore } from "./store";
import { clean } from "./text";
import type { AlertRow } from "./types";

const OWNER = "owner";
const HOUR = 3_600_000;
const STATE_KEY = "awareness.digest.state";
const REQUEST_KEY = "awareness.digest.request";
const SUMMARY_KEY = "awareness.digest.summaries";
const MAX_LIST = 8;
const MAX_SUMMARIES_PER_DAY = 3;
const SUMMARY_INPUT_CHARS = 3000;
const NOTIFY_TTL_FALLBACK_MS = 30 * 60_000;
const RETRY_MS = 10 * 60_000;

export interface DigestItem {
    id: string;
    title: string;
    urgency: number;
    createdAt: number;
    state: string;
}

export interface DigestSuggestion {
    alertId: string;
    alertTitle: string;
    suggestionId: string;
    label: string;
}

export interface DigestData {
    generatedAt: number;
    since: number;
    held: DigestItem[];
    expiredUnacked: DigestItem[];
    lowPriority: DigestItem[];
    watchers: { total: number; enabled: number; failing: Array<{ name: string; error: string }>; events: Record<string, number>; alerts: number };
    suggestions: DigestSuggestion[];
    summary?: string;
    text: string;
}

export type Summarizer = (input: string, language: string) => Promise<string | null>;

export interface DigestDeps {
    store: AwarenessStore;
    router: AlertRouter;
    settings: () => AwarenessSettings;
    now?: () => number;
    summarize?: Summarizer;
}

interface DigestState {
    lastAt?: number;
    lastDate?: string;
    attemptAt?: number;
}

function item(a: AlertRow): DigestItem {
    return { id: a.id, title: a.title, urgency: a.urgency, createdAt: a.createdAt, state: a.state };
}

function dateKey(ms: number): string {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const LABELS = {
    en: {
        hello: (h: string) => `Here is your digest, ${h}.`,
        held: "Held overnight",
        expired: "Critical alerts nobody acknowledged",
        low: "For your information",
        suggestions: "Suggested actions",
        watchers: (e: number, t: number, a: number, ev: number) => `Watchers: ${e} of ${t} active, ${ev} events and ${a} alerts in the last day.`,
        failing: "Watchers that are failing",
        quiet: "Nothing needs your attention.",
    },
    es: {
        hello: (h: string) => `Este es su resumen, ${h}.`,
        held: "Retenidas durante la noche",
        expired: "Alertas críticas sin confirmar",
        low: "Para su información",
        suggestions: "Acciones sugeridas",
        watchers: (e: number, t: number, a: number, ev: number) => `Vigilantes: ${e} de ${t} activos, ${ev} eventos y ${a} alertas en el último día.`,
        failing: "Vigilantes con fallos",
        quiet: "Nada requiere su atención.",
    },
} as const;

export function renderDigest(d: Omit<DigestData, "text">, settings: AwarenessSettings): string {
    const l = LABELS[settings.language];
    const lines: string[] = [l.hello(settings.honorific)];
    if (d.summary) lines.push("", d.summary);
    const section = (title: string, items: DigestItem[]) => {
        if (items.length === 0) return;
        lines.push("", `${title} (${items.length})`);
        for (const i of items.slice(0, MAX_LIST)) lines.push(`- ${i.title}`);
        if (items.length > MAX_LIST) lines.push(`- +${items.length - MAX_LIST}`);
    };
    section(l.expired, d.expiredUnacked);
    section(l.held, d.held);
    section(l.low, d.lowPriority);
    if (d.suggestions.length > 0) {
        lines.push("", l.suggestions);
        for (const s of d.suggestions.slice(0, MAX_LIST)) lines.push(`- ${s.alertTitle}: ${s.label}`);
    }
    const events = Object.values(d.watchers.events).reduce((a, b) => a + b, 0);
    lines.push("", l.watchers(d.watchers.enabled, d.watchers.total, d.watchers.alerts, events));
    if (d.watchers.failing.length > 0) {
        lines.push(l.failing);
        for (const f of d.watchers.failing.slice(0, MAX_LIST)) lines.push(`- ${f.name}: ${f.error}`);
    }
    if (d.held.length + d.expiredUnacked.length + d.lowPriority.length + d.suggestions.length === 0) lines.push(l.quiet);
    return lines.join("\n");
}

export class DigestService {
    private readonly store: AwarenessStore;
    private readonly router: AlertRouter;
    private readonly settings: () => AwarenessSettings;
    private readonly now: () => number;
    private readonly summarize?: Summarizer;
    private busy = false;

    constructor(deps: DigestDeps) {
        this.store = deps.store;
        this.router = deps.router;
        this.settings = deps.settings;
        this.now = deps.now ?? Date.now;
        this.summarize = deps.summarize;
    }

    private state(): DigestState {
        return this.store.getKv<DigestState>(STATE_KEY) ?? {};
    }

    build(): DigestData {
        const now = this.now();
        const settings = this.settings();
        const since = Math.max(this.state().lastAt ?? now - 24 * HOUR, now - 48 * HOUR);
        const held = this.store.listHeldForDigest(OWNER).filter(a => a.deliverAfter === null);
        const expiredUnacked = this.store.listUndigestedUnacked(OWNER, since);
        const lowPriority = this.store.listDigestLevel(OWNER, since);
        const watchers = this.store.listWatchers();
        const failing = watchers.filter(w => w.enabled && (w.consecutiveFailures > 0 || w.status === "error")).map(w => ({ name: w.name, error: clean(w.lastError ?? "failing", 80) }));
        const open = this.store.listOpen(OWNER);
        const suggestions: DigestSuggestion[] = [];
        for (const a of [...held, ...expiredUnacked, ...open]) {
            for (const s of a.suggestions) suggestions.push({ alertId: a.id, alertTitle: a.title, suggestionId: s.id, label: s.label });
        }
        const base = {
            generatedAt: now,
            since,
            held: held.map(item),
            expiredUnacked: expiredUnacked.map(item),
            lowPriority: lowPriority.map(item),
            watchers: { total: watchers.length, enabled: watchers.filter(w => w.enabled).length, failing, events: this.store.eventStats(now - 24 * HOUR), alerts: this.store.countAlertsSince(OWNER, now - 24 * HOUR) },
            suggestions,
        };
        return { ...base, text: renderDigest(base, settings) };
    }

    private async summaryFor(data: DigestData): Promise<string | null> {
        const settings = this.settings();
        if (!this.summarize || !settings.digest.summary) return null;
        const today = dateKey(this.now());
        const used = this.store.getKv<{ date: string; count: number }>(SUMMARY_KEY);
        const count = used?.date === today ? used.count : 0;
        if (count >= MAX_SUMMARIES_PER_DAY) return null;
        this.store.setKv(SUMMARY_KEY, { date: today, count: count + 1 }, this.now());
        try {
            const out = await this.summarize(data.text.slice(0, SUMMARY_INPUT_CHARS), settings.language);
            return out ? clean(out, 400) : null;
        } catch (err: any) {
            Log.warn("Digest summary failed", { error: err?.message ?? String(err) });
            return null;
        }
    }

    async generate(): Promise<DigestData> {
        const data = this.build();
        const summary = await this.summaryFor(data);
        if (!summary) return data;
        const base = { ...data, summary };
        return { ...base, text: renderDigest(base, this.settings()) };
    }

    frame(data: DigestData, id: string = randomUUID()): Record<string, unknown> {
        return {
            type: "digest",
            id,
            generatedAt: data.generatedAt,
            since: data.since,
            held: data.held,
            expiredUnacked: data.expiredUnacked,
            lowPriority: data.lowPriority,
            watchers: data.watchers,
            suggestions: data.suggestions,
            ...(data.summary ? { summary: data.summary } : {}),
            text: data.text,
        };
    }

    async deliver(): Promise<DigestData> {
        const data = await this.generate();
        const sent = this.router.deliverDigest(this.frame(data), data.text);
        if (sent.devices + sent.channels.length === 0) {
            this.store.setKv(STATE_KEY, { ...this.state(), attemptAt: this.now() }, this.now());
            Log.info("Digest not delivered: no device or channel reachable, will retry");
            return data;
        }
        Log.info("Digest delivered", { devices: sent.devices, channels: sent.channels, held: data.held.length, expiredUnacked: data.expiredUnacked.length });
        this.markIncluded(data);
        return data;
    }

    private markIncluded(data: DigestData): void {
        const now = this.now();
        const ttl = this.settings().notifyTtlMs || NOTIFY_TTL_FALLBACK_MS;
        for (const i of data.held) this.store.updateAlert(i.id, { state: "delivered", held: false, expiresAt: now + ttl, digestedAt: now }, now);
        for (const i of [...data.expiredUnacked, ...data.lowPriority]) this.store.updateAlert(i.id, { digestedAt: now }, now);
        this.store.setKv(STATE_KEY, { lastAt: now, lastDate: dateKey(now) }, now);
    }

    isDue(): boolean {
        const now = this.now();
        const settings = this.settings();
        if (!settings.digest.enabled || inQuietHours(now, settings.quietHours)) return false;
        const minutes = parseClock(settings.digest.time);
        if (minutes === null) return false;
        const d = new Date(now);
        if (d.getHours() * 60 + d.getMinutes() < minutes) return false;
        const state = this.state();
        if (state.lastDate === dateKey(now)) return false;
        return state.attemptAt === undefined || now - state.attemptAt >= RETRY_MS;
    }

    requestSend(): void {
        this.store.setKv(REQUEST_KEY, { at: this.now() }, this.now());
    }

    private takeRequest(): boolean {
        const req = this.store.getKv<{ at: number }>(REQUEST_KEY);
        if (!req) return false;
        this.store.setKv(REQUEST_KEY, null, this.now());
        return true;
    }

    async tick(): Promise<boolean> {
        if (this.busy) return false;
        this.busy = true;
        try {
            if (this.takeRequest() || this.isDue()) {
                await this.deliver();
                return true;
            }
            return false;
        } finally {
            this.busy = false;
        }
    }
}

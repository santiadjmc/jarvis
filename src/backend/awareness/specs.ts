import { z } from "zod";
import { WATCHER_KINDS, type WatcherKind } from "./types";

const health = {
    strikes: z.number().int().min(1).max(10).default(3),
    recoverStrikes: z.number().int().min(1).max(10).default(2),
    timeoutMs: z.number().int().min(500).max(30000).default(4000),
};

const hostName = z.string().trim().min(1).max(255).regex(/^[a-zA-Z0-9.\-:]+$/).refine(h => !h.startsWith("-"), "invalid host");

export const HttpSpec = z.object({
    url: z.string().trim().url().max(500).refine(u => /^https?:\/\//i.test(u), "only http and https URLs"),
    method: z.enum(["GET", "HEAD"]).default("GET"),
    expectStatus: z.array(z.number().int().min(100).max(599)).max(20).optional(),
    contains: z.string().max(200).optional(),
    ...health,
});

export const PortSpec = z.object({
    host: hostName,
    port: z.number().int().min(1).max(65535),
    ...health,
});

export const PingSpec = z.object({
    host: hostName,
    ...health,
});

export const SelfSpec = z.object({
    port: z.number().int().min(1).max(65535).optional(),
    host: hostName.default("127.0.0.1"),
    maxRssMb: z.number().int().min(64).max(1_000_000).optional(),
    ...health,
});

export const MetricSpec = z.object({
    metric: z.enum(["disk", "memory", "load"]),
    path: z.string().trim().min(1).max(500).optional(),
    warnAt: z.number().min(1).max(100).default(85),
    criticalAt: z.number().min(1).max(1000).default(95),
    hysteresis: z.number().min(0).max(50).default(5),
}).refine(s => s.warnAt < s.criticalAt, { message: "warnAt must be below criticalAt" });

export const GmailSpec = z.object({
    senders: z.array(z.string().trim().min(1).max(254)).max(50).default([]),
    labels: z.array(z.string().trim().min(1).max(60)).max(10).default(["INBOX"]),
    speakContent: z.boolean().default(true),
    maxPerPoll: z.number().int().min(1).max(50).default(20),
});

export const CalendarSpec = z.object({
    calendarId: z.string().trim().min(1).max(200).default("primary"),
    leadMinutes: z.number().int().min(0).max(720).default(15),
    lookaheadHours: z.number().int().min(1).max(72).default(24),
    requireLocation: z.boolean().default(false),
    speakTitle: z.boolean().default(false),
});

export const GithubSpec = z.object({
    repos: z.array(z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)).max(20).default([]),
    branches: z.array(z.string().trim().min(1).max(100)).max(10).optional(),
    tokenEnv: z.string().trim().regex(/^[A-Z][A-Z0-9_]*$/).default("JARVIS_GITHUB_TOKEN"),
    speakDetails: z.boolean().default(true),
});

const SCHEMAS = {
    http: HttpSpec,
    port: PortSpec,
    ping: PingSpec,
    self: SelfSpec,
    metric: MetricSpec,
    gmail: GmailSpec,
    calendar: CalendarSpec,
    github: GithubSpec,
} as const;

export interface KindInfo {
    defaultIntervalMs: number;
    minIntervalMs: number;
}

export const KIND_INFO: Record<WatcherKind, KindInfo> = {
    http: { defaultIntervalMs: 30_000, minIntervalMs: 10_000 },
    port: { defaultIntervalMs: 30_000, minIntervalMs: 10_000 },
    ping: { defaultIntervalMs: 30_000, minIntervalMs: 10_000 },
    self: { defaultIntervalMs: 30_000, minIntervalMs: 5_000 },
    metric: { defaultIntervalMs: 60_000, minIntervalMs: 10_000 },
    gmail: { defaultIntervalMs: 90_000, minIntervalMs: 30_000 },
    calendar: { defaultIntervalMs: 180_000, minIntervalMs: 60_000 },
    github: { defaultIntervalMs: 120_000, minIntervalMs: 60_000 },
};

export function isWatcherKind(value: unknown): value is WatcherKind {
    return typeof value === "string" && (WATCHER_KINDS as readonly string[]).includes(value);
}

export function parseSpec(kind: WatcherKind, raw: unknown): { ok: true; spec: Record<string, any> } | { ok: false; error: string } {
    const result = SCHEMAS[kind].safeParse(raw ?? {});
    if (result.success) return { ok: true, spec: result.data as Record<string, any> };
    return { ok: false, error: result.error.issues.map(i => `${i.path.join(".") || "spec"}: ${i.message}`).join("; ") };
}

export function specIncomplete(kind: WatcherKind, spec: Record<string, any>, rules: Record<string, any> = {}): string | null {
    const filtered = !!rules.match && ((rules.match.all?.length ?? 0) > 0 || (rules.match.any?.length ?? 0) > 0);
    if (kind === "gmail" && !filtered && (!Array.isArray(spec.senders) || spec.senders.length === 0)) return "add at least one VIP sender first";
    if (kind === "github" && (!Array.isArray(spec.repos) || spec.repos.length === 0)) return "add at least one repository first";
    return null;
}

const PredicateSchema = z.object({
    fact: z.string().trim().min(1).max(60),
    op: z.enum(["eq", "neq", "contains", "in", "regex", "gt", "gte", "lt", "lte"]),
    value: z.union([z.string().max(300), z.number(), z.boolean(), z.array(z.union([z.string().max(300), z.number()])).max(100)]),
});

export const RulesSchema = z.object({
    match: z.object({
        all: z.array(PredicateSchema).max(20).optional(),
        any: z.array(PredicateSchema).max(20).optional(),
    }).optional(),
    byKind: z.record(z.string().max(60), z.number().int().min(0).max(3)).optional(),
});

export const ActionSchema = z.object({
    tool: z.string().trim().min(1).max(80),
    params: z.record(z.string(), z.unknown()).default({}),
    on: z.enum(["alert", "recovered"]).default("alert"),
});

export const ActionsSchema = z.array(ActionSchema).max(3);

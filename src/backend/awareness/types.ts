export type Urgency = 0 | 1 | 2 | 3;

export const URGENCY_NAMES = ["log", "digest", "notify", "interrupt"] as const;
export type UrgencyName = (typeof URGENCY_NAMES)[number];

export function parseUrgency(value: unknown): Urgency | undefined {
    if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 3) return value as Urgency;
    if (typeof value === "string") {
        const idx = URGENCY_NAMES.indexOf(value.trim().toLowerCase() as UrgencyName);
        if (idx >= 0) return idx as Urgency;
        if (/^[0-3]$/.test(value.trim())) return Number(value.trim()) as Urgency;
    }
    return undefined;
}

export const WATCHER_KINDS = ["http", "port", "ping", "metric", "self", "gmail", "calendar", "github"] as const;
export type WatcherKind = (typeof WATCHER_KINDS)[number];

export type WatcherOrigin = "user" | "external" | "builtin";

export type Operator = "eq" | "neq" | "contains" | "in" | "regex" | "gt" | "gte" | "lt" | "lte";

export interface Predicate {
    fact: string;
    op: Operator;
    value: string | number | boolean | Array<string | number>;
}

export interface RuleSet {
    match?: { all?: Predicate[]; any?: Predicate[] };
    byKind?: Record<string, number>;
}

export interface WatcherAction {
    tool: string;
    params: Record<string, unknown>;
    on: "alert" | "recovered";
}

export interface WatcherRow {
    id: string;
    owner: string;
    name: string;
    kind: WatcherKind;
    spec: Record<string, any>;
    rules: RuleSet;
    origin: WatcherOrigin;
    originSources: string[];
    defaultUrgency: Urgency;
    maxUrgency: Urgency;
    breakQuiet: boolean;
    intervalMs: number;
    nextRunAt: number;
    cursor: any;
    cooldownMs: number;
    oneShot: boolean;
    expiresAt: number | null;
    actions: WatcherAction[];
    enabled: boolean;
    status: string;
    lastRunAt: number | null;
    lastError: string | null;
    consecutiveFailures: number;
    createdAt: number;
    updatedAt: number;
}

export type FactValue = string | number | boolean;

export interface NewEvent {
    source: string;
    kind: string;
    dedupeKey: string;
    occurredAt: number;
    subject: string;
    facts: Record<string, FactValue>;
    excerpt?: string;
    untrusted: boolean;
    taintSources: string[];
    severityHint?: Urgency;
    suggestions?: Suggestion[];
    alertKey?: string;
    resolves?: boolean;
}

export type EventStatus = "new" | "suppressed" | "logged" | "filtered" | "alerted" | "dropped" | "merged";

export interface StoredEvent extends NewEvent {
    id: string;
    watcherId: string;
    ingestedAt: number;
    status: EventStatus;
    decision: string | null;
    alertId: string | null;
}

export interface Suggestion {
    id: string;
    label: string;
    tool: string;
    params: Record<string, unknown>;
}

export type AlertState = "pending" | "delivered" | "acked" | "snoozed" | "expired" | "expired_unacked" | "suppressed" | "resolved";

export const OPEN_STATES: AlertState[] = ["pending", "delivered", "snoozed"];

export interface AlertRow {
    id: string;
    owner: string;
    watcherId: string | null;
    alertKey: string;
    urgency: Urgency;
    breakQuiet: boolean;
    title: string;
    body: string;
    spoken: string | null;
    eventIds: string[];
    eventCount: number;
    state: AlertState;
    createdAt: number;
    updatedAt: number;
    deliverAfter: number | null;
    held: boolean;
    escalationStep: number;
    nextEscalationAt: number | null;
    expiresAt: number | null;
    cooldownUntil: number | null;
    ladderStartedAt: number | null;
    ackToken: string | null;
    suggestions: Suggestion[];
    digestedAt: number | null;
}

export type AckAction = "ack" | "snooze" | "dismiss" | "open";

export interface PollResult {
    events: NewEvent[];
    cursor: unknown;
    delayMs?: number;
}

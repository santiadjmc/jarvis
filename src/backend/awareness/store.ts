import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { getDb } from "../db/connection";
import type {
    AckAction, AlertRow, AlertState, EventStatus, NewEvent, StoredEvent, Suggestion, Urgency, WatcherAction, WatcherKind, WatcherOrigin, WatcherRow,
} from "./types";
import { OPEN_STATES } from "./types";

type Row = Record<string, any>;

function json<T>(raw: unknown, fallback: T): T {
    if (typeof raw !== "string" || raw === "") return fallback;
    try {
        return JSON.parse(raw) as T;
    } catch {
        return fallback;
    }
}

function watcherFromRow(r: Row): WatcherRow {
    return {
        id: r.id,
        owner: r.owner,
        name: r.name,
        kind: r.kind as WatcherKind,
        spec: json(r.spec_json, {}),
        rules: json(r.rules_json, {}),
        origin: r.origin as WatcherOrigin,
        originSources: json(r.origin_sources, []),
        defaultUrgency: r.default_urgency as Urgency,
        maxUrgency: r.max_urgency as Urgency,
        breakQuiet: r.break_quiet === 1,
        intervalMs: r.interval_ms,
        nextRunAt: r.next_run_at,
        cursor: json(r.cursor_json, null),
        cooldownMs: r.cooldown_ms,
        oneShot: r.one_shot === 1,
        expiresAt: r.expires_at ?? null,
        actions: json<WatcherAction[]>(r.actions_json, []),
        enabled: r.enabled === 1,
        status: r.status,
        lastRunAt: r.last_run_at ?? null,
        lastError: r.last_error ?? null,
        consecutiveFailures: r.consecutive_failures,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
    };
}

function eventFromRow(r: Row): StoredEvent {
    return {
        id: r.id,
        watcherId: r.watcher_id,
        source: r.source,
        kind: r.kind,
        dedupeKey: r.dedupe_key,
        occurredAt: r.occurred_at,
        ingestedAt: r.ingested_at,
        subject: r.subject,
        facts: json(r.facts_json, {}),
        excerpt: r.excerpt ?? undefined,
        untrusted: r.untrusted === 1,
        taintSources: json(r.taint_sources, []),
        severityHint: r.severity_hint ?? undefined,
        status: r.status as EventStatus,
        decision: r.decision ?? null,
        alertId: r.alert_id ?? null,
    };
}

function alertFromRow(r: Row): AlertRow {
    return {
        id: r.id,
        owner: r.owner,
        watcherId: r.watcher_id ?? null,
        alertKey: r.alert_key,
        urgency: r.urgency as Urgency,
        breakQuiet: r.break_quiet === 1,
        title: r.title,
        body: r.body,
        spoken: r.spoken ?? null,
        eventIds: json(r.event_ids, []),
        eventCount: r.event_count,
        state: (r.state === "expired" && r.expired_unacked === 1 ? "expired_unacked" : r.state) as AlertState,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        deliverAfter: r.deliver_after ?? null,
        held: r.held === 1,
        escalationStep: r.escalation_step,
        nextEscalationAt: r.next_escalation_at ?? null,
        expiresAt: r.expires_at ?? null,
        cooldownUntil: r.cooldown_until ?? null,
        ladderStartedAt: r.ladder_started_at ?? null,
        ackToken: r.ack_token ?? null,
        suggestions: json<Suggestion[]>(r.suggestions_json, []),
        digestedAt: r.digested_at ?? null,
    };
}

export interface NewWatcher {
    id?: string;
    name: string;
    kind: WatcherKind;
    spec: Record<string, unknown>;
    rules?: Record<string, unknown>;
    origin?: WatcherOrigin;
    originSources?: string[];
    defaultUrgency?: Urgency;
    maxUrgency?: Urgency;
    breakQuiet?: boolean;
    intervalMs: number;
    cooldownMs?: number;
    oneShot?: boolean;
    expiresAt?: number | null;
    actions?: WatcherAction[];
    enabled?: boolean;
    owner?: string;
}

export type WatcherPatch = Partial<Pick<WatcherRow, "name" | "spec" | "rules" | "defaultUrgency" | "maxUrgency" | "breakQuiet" | "intervalMs" | "cooldownMs" | "oneShot" | "expiresAt" | "actions" | "enabled">>;

export type AlertPatch = Partial<Pick<AlertRow, "urgency" | "title" | "body" | "spoken" | "eventIds" | "eventCount" | "state" | "deliverAfter" | "held" | "escalationStep" | "nextEscalationAt" | "expiresAt" | "cooldownUntil" | "breakQuiet" | "ladderStartedAt" | "ackToken" | "suggestions" | "digestedAt">>;

const ALERT_COLUMNS: Record<keyof AlertPatch, string> = {
    urgency: "urgency", title: "title", body: "body", spoken: "spoken", eventIds: "event_ids", eventCount: "event_count", state: "state",
    deliverAfter: "deliver_after", held: "held", escalationStep: "escalation_step", nextEscalationAt: "next_escalation_at", expiresAt: "expires_at",
    cooldownUntil: "cooldown_until", breakQuiet: "break_quiet", ladderStartedAt: "ladder_started_at", ackToken: "ack_token", suggestions: "suggestions_json", digestedAt: "digested_at",
};

export class AwarenessStore {
    constructor(private readonly dbSource: () => DatabaseSync = getDb) {}

    private get db(): DatabaseSync {
        return this.dbSource();
    }

    insertWatcher(input: NewWatcher, now = Date.now()): WatcherRow {
        const id = input.id ?? randomUUID();
        this.db.prepare(`INSERT INTO watchers (id, owner, name, kind, spec_json, rules_json, origin, origin_sources, default_urgency, max_urgency, break_quiet, interval_ms, next_run_at, cooldown_ms, one_shot, expires_at, actions_json, enabled, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            id, input.owner ?? "owner", input.name, input.kind, JSON.stringify(input.spec), JSON.stringify(input.rules ?? {}), input.origin ?? "user",
            JSON.stringify(input.originSources ?? []), input.defaultUrgency ?? 2, input.maxUrgency ?? 2, input.breakQuiet ? 1 : 0, input.intervalMs, now,
            input.cooldownMs ?? 900_000, input.oneShot ? 1 : 0, input.expiresAt ?? null, JSON.stringify(input.actions ?? []), input.enabled === false ? 0 : 1, now, now,
        );
        return this.getWatcher(id)!;
    }

    getWatcher(id: string): WatcherRow | undefined {
        const r = this.db.prepare("SELECT * FROM watchers WHERE id = ?").get(id) as Row | undefined;
        return r ? watcherFromRow(r) : undefined;
    }

    findWatcher(ref: string): WatcherRow | undefined {
        const exact = this.getWatcher(ref);
        if (exact) return exact;
        const rows = this.db.prepare("SELECT * FROM watchers WHERE id LIKE ? ESCAPE '\\' OR lower(name) = lower(?)").all(`${ref.replace(/[%_\\]/g, "\\$&")}%`, ref) as Row[];
        return rows.length === 1 ? watcherFromRow(rows[0]) : undefined;
    }

    listWatchers(): WatcherRow[] {
        return (this.db.prepare("SELECT * FROM watchers ORDER BY origin = 'builtin' DESC, created_at, id").all() as Row[]).map(watcherFromRow);
    }

    countWatchers(): number {
        return Number((this.db.prepare("SELECT COUNT(*) AS n FROM watchers WHERE origin != 'builtin'").get() as Row).n);
    }

    countExternalWatchers(): number {
        return Number((this.db.prepare("SELECT COUNT(*) AS n FROM watchers WHERE origin = 'external'").get() as Row).n);
    }

    dueWatchers(now: number, limit: number): WatcherRow[] {
        return (this.db.prepare("SELECT * FROM watchers WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at LIMIT ?").all(now, limit) as Row[]).map(watcherFromRow);
    }

    updateWatcher(id: string, patch: WatcherPatch, now = Date.now()): WatcherRow | undefined {
        const sets: string[] = [];
        const args: Array<string | number | null> = [];
        const put = (col: string, value: string | number | null) => { sets.push(`${col} = ?`); args.push(value); };
        if (patch.name !== undefined) put("name", patch.name);
        if (patch.spec !== undefined) put("spec_json", JSON.stringify(patch.spec));
        if (patch.rules !== undefined) put("rules_json", JSON.stringify(patch.rules));
        if (patch.defaultUrgency !== undefined) put("default_urgency", patch.defaultUrgency);
        if (patch.maxUrgency !== undefined) put("max_urgency", patch.maxUrgency);
        if (patch.breakQuiet !== undefined) put("break_quiet", patch.breakQuiet ? 1 : 0);
        if (patch.intervalMs !== undefined) put("interval_ms", patch.intervalMs);
        if (patch.cooldownMs !== undefined) put("cooldown_ms", patch.cooldownMs);
        if (patch.oneShot !== undefined) put("one_shot", patch.oneShot ? 1 : 0);
        if (patch.expiresAt !== undefined) put("expires_at", patch.expiresAt);
        if (patch.actions !== undefined) put("actions_json", JSON.stringify(patch.actions));
        if (patch.enabled !== undefined) put("enabled", patch.enabled ? 1 : 0);
        if (sets.length === 0) return this.getWatcher(id);
        put("updated_at", now);
        put("next_run_at", now);
        this.db.prepare(`UPDATE watchers SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);
        return this.getWatcher(id);
    }

    recordRun(id: string, run: { cursor: unknown; nextRunAt: number; now: number }): void {
        this.db.prepare("UPDATE watchers SET cursor_json = ?, next_run_at = ?, last_run_at = ?, last_error = NULL, consecutive_failures = 0, status = 'ok' WHERE id = ?")
            .run(JSON.stringify(run.cursor ?? null), run.nextRunAt, run.now, id);
    }

    recordFailure(id: string, run: { error: string; nextRunAt: number; now: number; failures: number }): void {
        this.db.prepare("UPDATE watchers SET next_run_at = ?, last_run_at = ?, last_error = ?, consecutive_failures = ?, status = 'error' WHERE id = ?")
            .run(run.nextRunAt, run.now, run.error.slice(0, 500), run.failures, id);
    }

    setStatus(id: string, status: string): void {
        this.db.prepare("UPDATE watchers SET status = ? WHERE id = ?").run(status, id);
    }

    disableWatcher(id: string, now: number): void {
        this.db.prepare("UPDATE watchers SET enabled = 0, updated_at = ? WHERE id = ?").run(now, id);
    }

    deleteWatcher(id: string): boolean {
        return this.db.prepare("DELETE FROM watchers WHERE id = ?").run(id).changes > 0;
    }

    insertEvent(watcherId: string, event: NewEvent, now: number, status: EventStatus = "new"): StoredEvent | null {
        const id = randomUUID();
        const result = this.db.prepare(`INSERT OR IGNORE INTO events (id, watcher_id, source, kind, dedupe_key, occurred_at, ingested_at, subject, facts_json, excerpt, untrusted, taint_sources, severity_hint, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            id, watcherId, event.source, event.kind, event.dedupeKey, event.occurredAt, now, event.subject.slice(0, 200), JSON.stringify(event.facts),
            event.excerpt ? event.excerpt.slice(0, 2048) : null, event.untrusted ? 1 : 0, JSON.stringify(event.taintSources), event.severityHint ?? null, status,
        );
        if (result.changes === 0) return null;
        return this.getEvent(id)!;
    }

    getEvent(id: string): StoredEvent | undefined {
        const r = this.db.prepare("SELECT * FROM events WHERE id = ?").get(id) as Row | undefined;
        return r ? eventFromRow(r) : undefined;
    }

    markEvent(id: string, status: EventStatus, decision: string | null, alertId: string | null = null): void {
        this.db.prepare("UPDATE events SET status = ?, decision = ?, alert_id = COALESCE(?, alert_id) WHERE id = ?").run(status, decision ? decision.slice(0, 300) : null, alertId, id);
    }

    listEvents(opts: { watcherId?: string; limit?: number } = {}): StoredEvent[] {
        const limit = Math.max(1, Math.min(500, opts.limit ?? 50));
        const rows = opts.watcherId
            ? this.db.prepare("SELECT * FROM events WHERE watcher_id = ? ORDER BY ingested_at DESC, rowid DESC LIMIT ?").all(opts.watcherId, limit)
            : this.db.prepare("SELECT * FROM events ORDER BY ingested_at DESC, rowid DESC LIMIT ?").all(limit);
        return (rows as Row[]).map(eventFromRow);
    }

    pruneEvents(before: number): number {
        return Number(this.db.prepare("DELETE FROM events WHERE ingested_at < ?").run(before).changes);
    }

    insertAlert(alert: Omit<AlertRow, "id"> & { id?: string }): AlertRow {
        const id = alert.id ?? randomUUID();
        this.db.prepare(`INSERT INTO alerts (id, owner, watcher_id, alert_key, urgency, break_quiet, title, body, spoken, event_ids, event_count, state, created_at, updated_at, deliver_after, held, escalation_step, next_escalation_at, expires_at, cooldown_until, ladder_started_at, ack_token, suggestions_json, digested_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            id, alert.owner, alert.watcherId, alert.alertKey, alert.urgency, alert.breakQuiet ? 1 : 0, alert.title, alert.body, alert.spoken, JSON.stringify(alert.eventIds),
            alert.eventCount, alert.state, alert.createdAt, alert.updatedAt, alert.deliverAfter, alert.held ? 1 : 0, alert.escalationStep, alert.nextEscalationAt, alert.expiresAt, alert.cooldownUntil,
            alert.ladderStartedAt, alert.ackToken, JSON.stringify(alert.suggestions), alert.digestedAt,
        );
        return this.getAlert(id)!;
    }

    getAlert(id: string): AlertRow | undefined {
        const r = this.db.prepare("SELECT * FROM alerts WHERE id = ?").get(id) as Row | undefined;
        return r ? alertFromRow(r) : undefined;
    }

    updateAlert(id: string, patch: AlertPatch, now: number): AlertRow | undefined {
        const sets: string[] = [];
        const args: Array<string | number | null> = [];
        for (const key of Object.keys(patch) as Array<keyof AlertPatch>) {
            const value = patch[key];
            if (value === undefined) continue;
            if (key === "state") {
                const unacked = value === "expired_unacked";
                sets.push("state = ?", "expired_unacked = ?");
                args.push(unacked ? "expired" : (value as string), unacked ? 1 : 0);
                continue;
            }
            sets.push(`${ALERT_COLUMNS[key]} = ?`);
            if (key === "eventIds" || key === "suggestions") args.push(JSON.stringify(value));
            else if (typeof value === "boolean") args.push(value ? 1 : 0);
            else args.push(value as string | number | null);
        }
        sets.push("updated_at = ?");
        args.push(now);
        this.db.prepare(`UPDATE alerts SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);
        return this.getAlert(id);
    }

    findOpenByKey(owner: string, key: string): AlertRow | undefined {
        const r = this.db.prepare(`SELECT * FROM alerts WHERE owner = ? AND alert_key = ? AND state IN (${OPEN_STATES.map(() => "?").join(",")})`).get(owner, key, ...OPEN_STATES) as Row | undefined;
        return r ? alertFromRow(r) : undefined;
    }

    latestForKey(owner: string, key: string): AlertRow | undefined {
        const r = this.db.prepare("SELECT * FROM alerts WHERE owner = ? AND alert_key = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(owner, key) as Row | undefined;
        return r ? alertFromRow(r) : undefined;
    }

    listOpen(owner: string): AlertRow[] {
        const rows = this.db.prepare(`SELECT * FROM alerts WHERE owner = ? AND state IN (${OPEN_STATES.map(() => "?").join(",")}) ORDER BY urgency DESC, created_at DESC`).all(owner, ...OPEN_STATES) as Row[];
        return rows.map(alertFromRow);
    }

    listRecent(owner: string, limit: number): AlertRow[] {
        return (this.db.prepare("SELECT * FROM alerts WHERE owner = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(owner, Math.max(1, Math.min(500, limit))) as Row[]).map(alertFromRow);
    }

    listDue(now: number): AlertRow[] {
        const rows = this.db.prepare(`SELECT * FROM alerts WHERE state IN ('pending','delivered','snoozed') AND (
            (deliver_after IS NOT NULL AND deliver_after <= ? AND state IN ('pending','snoozed'))
            OR (next_escalation_at IS NOT NULL AND next_escalation_at <= ? AND state IN ('pending','delivered'))
            OR (expires_at IS NOT NULL AND expires_at <= ?)
        ) ORDER BY created_at`).all(now, now, now) as Row[];
        return rows.map(alertFromRow);
    }

    listHeldForDigest(owner: string): AlertRow[] {
        const rows = this.db.prepare("SELECT * FROM alerts WHERE owner = ? AND held = 1 AND state = 'pending' ORDER BY urgency DESC, created_at").all(owner) as Row[];
        return rows.map(alertFromRow);
    }

    listUndigestedUnacked(owner: string, since: number): AlertRow[] {
        const rows = this.db.prepare("SELECT * FROM alerts WHERE owner = ? AND state = 'expired' AND expired_unacked = 1 AND digested_at IS NULL AND updated_at >= ? ORDER BY created_at").all(owner, since) as Row[];
        return rows.map(alertFromRow);
    }

    listDigestLevel(owner: string, since: number): AlertRow[] {
        const rows = this.db.prepare("SELECT * FROM alerts WHERE owner = ? AND urgency = 1 AND digested_at IS NULL AND created_at >= ? AND state NOT IN ('suppressed','resolved') ORDER BY created_at DESC").all(owner, since) as Row[];
        return rows.map(alertFromRow);
    }

    eventStats(since: number): Record<string, number> {
        const rows = this.db.prepare("SELECT status, COUNT(*) AS n FROM events WHERE ingested_at >= ? GROUP BY status").all(since) as Row[];
        const out: Record<string, number> = {};
        for (const r of rows) out[String(r.status)] = Number(r.n);
        return out;
    }

    countAlertsSince(owner: string, since: number): number {
        return Number((this.db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE owner = ? AND created_at >= ?").get(owner, since) as Row).n);
    }

    setPushToken(deviceId: string, provider: string, token: string, now: number): void {
        this.db.prepare("INSERT INTO device_push_tokens (device_id, provider, token, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(device_id) DO UPDATE SET provider = excluded.provider, token = excluded.token, updated_at = excluded.updated_at")
            .run(deviceId, provider, token, now);
    }

    listPushTokens(provider = "fcm"): Array<{ deviceId: string; token: string; updatedAt: number }> {
        return (this.db.prepare("SELECT * FROM device_push_tokens WHERE provider = ? ORDER BY updated_at DESC").all(provider) as Row[]).map(r => ({ deviceId: r.device_id, token: r.token, updatedAt: r.updated_at }));
    }

    deletePushToken(token: string): void {
        this.db.prepare("DELETE FROM device_push_tokens WHERE token = ?").run(token);
    }

    insertAction(row: { alertId: string; suggestionId: string; tool: string; params: Record<string, unknown>; mode: "owner" | "auto"; status: string; error?: string; at: number }): string {
        const id = randomUUID();
        this.db.prepare("INSERT INTO alert_actions (id, alert_id, suggestion_id, tool, params_json, mode, status, error, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .run(id, row.alertId, row.suggestionId, row.tool, JSON.stringify(row.params), row.mode, row.status, row.error ?? null, row.at);
        return id;
    }

    finishAction(id: string, status: string, error?: string): void {
        this.db.prepare("UPDATE alert_actions SET status = ?, error = ? WHERE id = ?").run(status, error ? error.slice(0, 300) : null, id);
    }

    listActions(alertId: string): Array<{ id: string; suggestionId: string; tool: string; params: Record<string, unknown>; mode: string; status: string; error: string | null; at: number }> {
        return (this.db.prepare("SELECT * FROM alert_actions WHERE alert_id = ? ORDER BY at, rowid").all(alertId) as Row[]).map(r => ({
            id: r.id, suggestionId: r.suggestion_id, tool: r.tool, params: json(r.params_json, {}), mode: r.mode, status: r.status, error: r.error ?? null, at: r.at,
        }));
    }

    countAutoActionsSince(tool: string, params: Record<string, unknown>, since: number): number {
        return Number((this.db.prepare("SELECT COUNT(*) AS n FROM alert_actions WHERE mode = 'auto' AND tool = ? AND params_json = ? AND at >= ?").get(tool, JSON.stringify(params), since) as Row).n);
    }

    countCreatedSince(owner: string, urgency: Urgency, since: number): number {
        return Number((this.db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE owner = ? AND urgency = ? AND created_at >= ? AND state != 'suppressed' AND held = 0").get(owner, urgency, since) as Row).n);
    }

    pruneAlerts(before: number): number {
        return Number(this.db.prepare("DELETE FROM alerts WHERE created_at < ? AND state NOT IN ('pending','delivered','snoozed')").run(before).changes);
    }

    insertDelivery(row: { alertId: string; channel: string; deviceId: string | null; step: number; sentAt: number; result?: string; error?: string }): string {
        const id = randomUUID();
        this.db.prepare("INSERT INTO alert_deliveries (id, alert_id, channel, device_id, step, sent_at, result, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
            .run(id, row.alertId, row.channel, row.deviceId, row.step, row.sentAt, row.result ?? "sent", row.error ?? null);
        return id;
    }

    markShown(alertId: string, deviceId: string | null, at: number): number {
        return Number(this.db.prepare("UPDATE alert_deliveries SET shown_at = ? WHERE alert_id = ? AND shown_at IS NULL AND (device_id IS ? OR device_id = ?)").run(at, alertId, deviceId, deviceId).changes);
    }

    listDeliveries(alertId: string): Array<{ id: string; channel: string; deviceId: string | null; step: number; sentAt: number; shownAt: number | null; result: string | null; error: string | null }> {
        return (this.db.prepare("SELECT * FROM alert_deliveries WHERE alert_id = ? ORDER BY sent_at, rowid").all(alertId) as Row[]).map(r => ({
            id: r.id, channel: r.channel, deviceId: r.device_id ?? null, step: r.step, sentAt: r.sent_at, shownAt: r.shown_at ?? null, result: r.result ?? null, error: r.error ?? null,
        }));
    }

    listAcksSince(at: number, via: string): Array<{ alertId: string; action: string; at: number }> {
        return (this.db.prepare("SELECT alert_id, action, at FROM alert_acks WHERE at > ? AND via = ? ORDER BY at, rowid").all(at, via) as Row[]).map(r => ({ alertId: r.alert_id, action: r.action, at: r.at }));
    }

    getKv<T>(key: string): T | undefined {
        const r = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as Row | undefined;
        return r ? json<T | undefined>(r.value, undefined) : undefined;
    }

    setKv(key: string, value: unknown, now: number): void {
        this.db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(key, JSON.stringify(value), now);
    }

    insertAck(row: { alertId: string; deviceId: string | null; via: string; action: AckAction; snoozeUntil?: number | null; at: number }): void {
        this.db.prepare("INSERT INTO alert_acks (id, alert_id, device_id, via, action, snooze_until, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
            .run(randomUUID(), row.alertId, row.deviceId, row.via, row.action, row.snoozeUntil ?? null, row.at);
    }

    listAcks(alertId: string): Array<{ deviceId: string | null; via: string; action: string; at: number }> {
        return (this.db.prepare("SELECT * FROM alert_acks WHERE alert_id = ? ORDER BY at, rowid").all(alertId) as Row[]).map(r => ({ deviceId: r.device_id ?? null, via: r.via, action: r.action, at: r.at }));
    }
}

let shared: AwarenessStore | null = null;

export function awarenessStore(): AwarenessStore {
    if (!shared) shared = new AwarenessStore();
    return shared;
}

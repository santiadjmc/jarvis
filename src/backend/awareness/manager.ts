import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import Log from "../Log";
import { ladderPlan, type RungHandler, type RungId } from "./escalation";
import { evaluate } from "./rules";
import { AlertRouter, type DeviceInfo } from "./router";
import { inQuietHours, quietEnd, type AwarenessSettings } from "./settings";
import type { AwarenessStore } from "./store";
import { autoActAllowed, suggestionsFor } from "./suggestions";
import { clean, render, type RenderContext } from "./text";
import type { AckAction, AlertRow, NewEvent, StoredEvent, Suggestion, Urgency, WatcherAction, WatcherRow } from "./types";
import { OPEN_STATES } from "./types";

export const OWNER = "owner";

const HOUR = 3_600_000;
const DIGEST_TTL_MS = 24 * HOUR;
const MAX_EVENT_REFS = 50;
const DEFAULT_SNOOZE_MS = 15 * 60_000;
const AUTO_ACT_WINDOW_MS = HOUR;
const HELD_DIGEST_TTL_MS = 2 * DIGEST_TTL_MS;

export type ActionRunner = (watcher: WatcherRow, action: WatcherAction, alert: AlertRow) => Promise<void> | void;

export interface ManagerDeps {
    store: AwarenessStore;
    router: AlertRouter;
    settings: () => AwarenessSettings;
    now?: () => number;
    runAction?: ActionRunner;
    onWatcherDone?: (watcherId: string) => void;
    rungs?: RungHandler[];
}

export interface IngestResult {
    stored: number;
    duplicates: number;
    alerts: string[];
    outcomes: Array<{ kind: string; outcome: string }>;
}

export interface Preview {
    kind: string;
    subject: string;
    pass: boolean;
    urgency: number;
    reason: string;
    title: string;
    spoken: string | null;
    delivery: string;
}

export interface AckContext {
    deviceId?: string | null;
    via: string;
    snoozeMs?: number;
    suggestionId?: string;
    ackToken?: string;
}

export interface SuggestionOutcome {
    ok: boolean;
    status: string;
}

function ctxFor(watcher: WatcherRow, settings: AwarenessSettings): RenderContext {
    return {
        language: settings.language,
        honorific: settings.honorific,
        watcherName: watcher.name,
        speakContent: watcher.spec.speakContent !== false && watcher.spec.speakTitle !== false,
    };
}

export class AlertManager {
    private readonly store: AwarenessStore;
    private readonly router: AlertRouter;
    private readonly settings: () => AwarenessSettings;
    private readonly now: () => number;
    private readonly runAction?: ActionRunner;
    private readonly onWatcherDone?: (id: string) => void;
    private readonly rungs = new Map<RungId, RungHandler>();
    private ackCursor: number;

    constructor(deps: ManagerDeps) {
        this.store = deps.store;
        this.router = deps.router;
        this.settings = deps.settings;
        this.now = deps.now ?? Date.now;
        this.runAction = deps.runAction;
        this.onWatcherDone = deps.onWatcherDone;
        for (const handler of deps.rungs ?? []) this.rungs.set(handler.id, handler);
        this.ackCursor = this.now();
    }

    setRung(handler: RungHandler): void {
        this.rungs.set(handler.id, handler);
    }

    isCritical(watcher: WatcherRow | undefined, event: Pick<NewEvent, "kind" | "untrusted">, urgency: number): boolean {
        if (!watcher || urgency < 3 || watcher.origin === "external" || event.untrusted) return false;
        return watcher.breakQuiet || this.settings().criticalClasses.includes(event.kind.toLowerCase());
    }

    preview(watcher: WatcherRow, events: NewEvent[]): Preview[] {
        const settings = this.settings();
        const now = this.now();
        return events.map(event => {
            const verdict = evaluate(watcher, event);
            const text = render(event, ctxFor(watcher, settings));
            let delivery = "not alerting";
            if (verdict.pass) {
                if (verdict.urgency === 0 && !verdict.resolves) delivery = "logged only";
                else if (verdict.urgency === 1) delivery = "digest";
                else if (verdict.urgency >= 2 && inQuietHours(now, settings.quietHours) && !this.isCritical(watcher, event, verdict.urgency)) delivery = verdict.urgency === 2 && settings.digest.enabled ? "held for the morning digest" : "held until quiet hours end";
                else delivery = verdict.urgency >= 3 ? "interrupt" : "notify";
                if (verdict.resolves) delivery = `resolves the open alert, then ${delivery}`;
            }
            return { kind: event.kind, subject: event.subject, pass: verdict.pass, urgency: verdict.urgency, reason: verdict.reason, title: text.title, spoken: text.spoken, delivery };
        });
    }

    ingest(watcher: WatcherRow, events: NewEvent[]): IngestResult {
        const result: IngestResult = { stored: 0, duplicates: 0, alerts: [], outcomes: [] };
        const now = this.now();
        for (const event of events) {
            const stored = this.store.insertEvent(watcher.id, event, now);
            if (!stored) {
                result.duplicates++;
                continue;
            }
            result.stored++;
            const outcome = this.process(watcher, { ...stored, alertKey: event.alertKey, resolves: event.resolves, suggestions: event.suggestions }, result);
            result.outcomes.push({ kind: event.kind, outcome });
        }
        return result;
    }

    private process(watcher: WatcherRow, event: StoredEvent, result: IngestResult): string {
        const verdict = evaluate(watcher, event);
        if (!verdict.pass) {
            this.store.markEvent(event.id, "filtered", verdict.reason);
            return "filtered";
        }
        if (verdict.resolves) return this.resolve(watcher, event, verdict.alertKey, verdict.urgency, verdict.reason, result);
        if (verdict.urgency === 0) {
            this.store.markEvent(event.id, "logged", verdict.reason);
            return "logged";
        }
        return this.raise(watcher, event, verdict.alertKey, verdict.urgency, verdict.reason, result);
    }

    private resolve(watcher: WatcherRow, event: StoredEvent, key: string, urgency: Urgency, reason: string, result: IngestResult): string {
        const now = this.now();
        const open = this.store.findOpenByKey(OWNER, key);
        const latest = this.store.latestForKey(OWNER, key);
        let announce = false;
        if (open) {
            const delivered = this.store.listDeliveries(open.id).length > 0;
            this.store.updateAlert(open.id, { state: "resolved", nextEscalationAt: null, deliverAfter: null, expiresAt: null, cooldownUntil: null }, now);
            this.store.insertAck({ alertId: open.id, deviceId: null, via: "system", action: "ack", at: now });
            this.router.broadcastUpdate({ id: open.id, state: "resolved", action: "resolved" });
            announce = delivered || open.state === "snoozed";
        } else if (latest && latest.state !== "resolved") {
            this.store.updateAlert(latest.id, { cooldownUntil: null }, now);
            announce = true;
        }
        this.store.markEvent(event.id, "merged", `resolves ${key}: ${reason}`, open?.id ?? null);
        if (!announce || urgency < 1) return "resolved";
        const rendered = render(event, ctxFor(watcher, this.settings()));
        const alert = this.createAlert(watcher, event, `${key}:recovered`, urgency, rendered, result, { bypass: true, cooldown: false });
        if (alert) this.fireActions(watcher, alert, "recovered");
        return alert ? "resolved+announced" : "resolved";
    }

    private raise(watcher: WatcherRow, event: StoredEvent, key: string, urgency: Urgency, reason: string, result: IngestResult): string {
        const now = this.now();
        const settings = this.settings();
        const rendered = render(event, ctxFor(watcher, settings));
        const open = this.store.findOpenByKey(OWNER, key);
        if (open) {
            const raised = urgency > open.urgency;
            const ids = [...open.eventIds, event.id].slice(-MAX_EVENT_REFS);
            const updated = this.store.updateAlert(open.id, {
                eventIds: ids,
                eventCount: open.eventCount + 1,
                ...(raised ? { urgency, title: rendered.title, body: rendered.body, spoken: rendered.spoken, breakQuiet: this.isCritical(watcher, event, urgency) } : {}),
            }, now)!;
            this.store.markEvent(event.id, "merged", `merged into open alert (${reason})`, open.id);
            if (raised && !open.held) {
                this.startLadder(updated, now);
                this.store.updateAlert(open.id, { state: "pending", escalationStep: 0 }, now);
                this.deliver(this.store.getAlert(open.id)!, 0);
            } else {
                this.router.broadcastUpdate({ id: open.id, state: updated.state, action: "updated", eventCount: updated.eventCount, title: updated.title, body: updated.body, urgency: updated.urgency });
            }
            return raised ? "merged+raised" : "merged";
        }
        const latest = this.store.latestForKey(OWNER, key);
        if (latest && latest.cooldownUntil && latest.cooldownUntil > now && urgency <= latest.urgency) {
            this.store.markEvent(event.id, "suppressed", `cooldown until ${new Date(latest.cooldownUntil).toISOString()}`);
            return "suppressed:cooldown";
        }
        const alert = this.createAlert(watcher, event, key, urgency, rendered, result, { bypass: false, cooldown: true });
        if (!alert) return "suppressed";
        this.fireActions(watcher, alert, "alert");
        if (watcher.oneShot) {
            this.store.disableWatcher(watcher.id, now);
            this.onWatcherDone?.(watcher.id);
        }
        return `alert:${alert.urgency}${alert.held ? ":held" : ""}`;
    }

    private createAlert(
        watcher: WatcherRow,
        event: StoredEvent,
        key: string,
        wanted: Urgency,
        rendered: { title: string; body: string; spoken: string | null },
        result: IngestResult,
        opts: { bypass: boolean; cooldown: boolean },
    ): AlertRow | null {
        const now = this.now();
        const settings = this.settings();
        const critical = this.isCritical(watcher, event, wanted);
        let urgency: Urgency = wanted;
        let note = "";
        if (!opts.bypass && !critical) {
            if (urgency === 3 && this.store.countCreatedSince(OWNER, 3, now - HOUR) >= settings.caps.interruptsPerHour) {
                urgency = 2;
                note = "interrupt cap reached, folded into notify";
            }
            if (urgency === 2 && this.store.countCreatedSince(OWNER, 2, now - HOUR) >= settings.caps.notifiesPerHour) {
                urgency = 1;
                note = "notify cap reached, folded into the digest";
            }
        }
        let held = false;
        let deliverAfter: number | null = null;
        let heldExpiry: number | null = null;
        if (urgency >= 2 && inQuietHours(now, settings.quietHours) && !critical) {
            held = true;
            if (urgency === 2 && settings.digest.enabled) heldExpiry = now + HELD_DIGEST_TTL_MS;
            else deliverAfter = quietEnd(now, settings.quietHours);
        }
        const alert = this.store.insertAlert({
            owner: OWNER,
            watcherId: watcher.id,
            alertKey: key,
            urgency,
            breakQuiet: critical && urgency === 3,
            title: rendered.title,
            body: rendered.body,
            spoken: rendered.spoken,
            eventIds: [event.id],
            eventCount: 1,
            state: "pending",
            createdAt: now,
            updatedAt: now,
            deliverAfter,
            held,
            escalationStep: 0,
            nextEscalationAt: null,
            expiresAt: heldExpiry,
            cooldownUntil: opts.cooldown && watcher.cooldownMs > 0 ? now + watcher.cooldownMs : null,
            ladderStartedAt: null,
            ackToken: randomBytes(12).toString("hex"),
            suggestions: suggestionsFor(watcher, event),
            digestedAt: null,
        });
        const decision = `${held ? "held for quiet hours" : "alert"} u${urgency}${note ? `; ${note}` : ""}`;
        this.store.markEvent(event.id, "alerted", decision, alert.id);
        result.alerts.push(alert.id);
        if (held) return alert;
        const started = this.startLadder(alert, now);
        if (urgency >= 2) this.deliver(started, 0);
        const fresh = this.store.getAlert(alert.id)!;
        if (fresh.breakQuiet) this.autoAct(watcher, event, fresh);
        return fresh;
    }

    private startLadder(alert: AlertRow, now: number): AlertRow {
        const s = this.settings();
        if (alert.urgency >= 3) {
            const plan = ladderPlan(s.ladder);
            return this.store.updateAlert(alert.id, {
                ladderStartedAt: now,
                nextEscalationAt: plan.length > 0 ? now + plan[0].at : null,
                expiresAt: now + s.ladder.expireAfterMs,
                escalationStep: 0,
            }, now)!;
        }
        const patch = alert.urgency === 2
            ? { nextEscalationAt: null, expiresAt: now + s.notifyTtlMs, escalationStep: 0 }
            : { nextEscalationAt: null, expiresAt: now + DIGEST_TTL_MS, escalationStep: 0 };
        return this.store.updateAlert(alert.id, patch, now)!;
    }

    private deliver(alert: AlertRow, step: number): DeviceInfo[] {
        const now = this.now();
        const sent = this.router.deliver(alert, step);
        for (const device of sent) {
            this.store.insertDelivery({ alertId: alert.id, channel: device.type === "desktop" ? "desktop" : "mobile", deviceId: device.deviceId, step, sentAt: now });
        }
        let channelCount = 0;
        if (step === 0) {
            for (const name of alert.urgency >= 3 ? [] : this.router.deliverChannels(alert)) {
                channelCount++;
                this.store.insertDelivery({ alertId: alert.id, channel: name, deviceId: null, step, sentAt: now });
            }
            for (const device of this.router.legacyCopies(alert, randomUUID())) {
                this.store.insertDelivery({ alertId: alert.id, channel: "legacy", deviceId: device.deviceId, step, sentAt: now });
            }
        }
        if (sent.length + channelCount > 0 && alert.state === "pending") this.store.updateAlert(alert.id, { state: "delivered" }, now);
        return sent;
    }

    private fireActions(watcher: WatcherRow, alert: AlertRow, on: WatcherAction["on"]): void {
        if (!this.runAction || watcher.origin === "external") return;
        for (const action of watcher.actions) {
            if (action.on !== on) continue;
            const fixed: WatcherAction = { tool: action.tool, on: action.on, params: JSON.parse(JSON.stringify(action.params ?? {})) };
            Promise.resolve(this.runAction(watcher, fixed, alert)).catch(err => Log.warn("Watcher action failed", { watcher: watcher.id, tool: action.tool, error: err?.message ?? String(err) }));
        }
    }

    tick(): void {
        const now = this.now();
        for (const alert of this.store.listDue(now)) {
            try {
                this.step(alert, now);
            } catch (err: any) {
                Log.warn("Alert step failed", { alert: alert.id, error: err?.message ?? String(err) });
            }
        }
        for (const alert of this.store.listOpen(OWNER)) {
            if (alert.state === "pending" && !alert.held && alert.deliverAfter === null && alert.urgency >= 2 && this.store.listDeliveries(alert.id).length === 0) {
                this.deliver(alert, 0);
            }
        }
        this.releaseDigestHeld(now);
        this.relayExternalAcks();
    }

    private releaseDigestHeld(now: number): void {
        const s = this.settings();
        if (s.digest.enabled || inQuietHours(now, s.quietHours)) return;
        for (const alert of this.store.listHeldForDigest(OWNER)) {
            if (alert.deliverAfter !== null) continue;
            const released = this.store.updateAlert(alert.id, { state: "pending", held: false, escalationStep: 0, breakQuiet: false }, now)!;
            this.deliver(this.startLadder(released, now), 0);
        }
    }

    private relayExternalAcks(): void {
        const since = this.ackCursor;
        const rows = this.store.listAcksSince(since, "cli");
        if (rows.length === 0) return;
        this.ackCursor = Math.max(...rows.map(r => r.at));
        for (const row of rows) {
            const alert = this.store.getAlert(row.alertId);
            if (alert) this.router.broadcastUpdate({ id: alert.id, state: alert.state, action: row.action });
        }
    }

    private step(alert: AlertRow, now: number): void {
        const s = this.settings();
        if (alert.expiresAt !== null && alert.expiresAt <= now) {
            this.expire(alert, now);
            return;
        }
        if (alert.deliverAfter !== null && alert.deliverAfter <= now && (alert.state === "snoozed" || alert.held)) {
            const urgency = alert.held ? (Math.min(alert.urgency, 2) as Urgency) : alert.urgency;
            const released = this.store.updateAlert(alert.id, { state: "pending", held: false, deliverAfter: null, urgency, escalationStep: 0, breakQuiet: false }, now)!;
            const started = this.startLadder(released, now);
            this.deliver(started, 0);
            return;
        }
        if (alert.nextEscalationAt !== null && alert.nextEscalationAt <= now && (alert.state === "pending" || alert.state === "delivered")) {
            this.climb(alert, now, ladderPlan(s.ladder));
        }
    }

    private climb(alert: AlertRow, now: number, plan: ReturnType<typeof ladderPlan>): void {
        const start = alert.ladderStartedAt ?? alert.createdAt;
        let step = alert.escalationStep;
        while (step < plan.length && start + plan[step].at <= now) {
            if (step === 0) this.deliver(alert, 1);
            this.fireRung(alert, plan[step].id, step + 1, now);
            step++;
        }
        const updated = this.store.updateAlert(alert.id, { escalationStep: step, nextEscalationAt: step < plan.length ? start + plan[step].at : null }, now)!;
        this.router.broadcastUpdate({ id: alert.id, state: updated.state, action: "escalated" });
    }

    private rungEnabled(id: RungId): boolean {
        const t = this.settings().telephony;
        if (id === "sms") return t.smsEnabled;
        if (id === "call") return t.callEnabled;
        return true;
    }

    private fireRung(alert: AlertRow, id: RungId, step: number, now: number): void {
        const handler = this.rungs.get(id);
        if (!handler || !this.rungEnabled(id) || !handler.available()) {
            this.store.insertDelivery({ alertId: alert.id, channel: id, deviceId: null, step, sentAt: now, result: "skipped", error: handler && !this.rungEnabled(id) ? "disabled" : "not configured" });
            return;
        }
        const record = (result: string, error?: string) => {
            try {
                this.store.insertDelivery({ alertId: alert.id, channel: id, deviceId: null, step, sentAt: now, result, error });
            } catch (err: any) {
                Log.warn("Could not record rung delivery", { alert: alert.id, rung: id, error: err?.message ?? String(err) });
            }
        };
        Promise.resolve()
            .then(() => handler.send(alert))
            .then(r => record(r.result, r.error))
            .catch(err => record("failed", String(err?.message ?? err).slice(0, 200)));
    }

    private expire(alert: AlertRow, now: number): void {
        if (alert.urgency >= 3) {
            this.store.updateAlert(alert.id, { state: "expired_unacked", nextEscalationAt: null, deliverAfter: null, expiresAt: null }, now);
            this.router.broadcastUpdate({ id: alert.id, state: "expired_unacked", action: "expired" });
            return;
        }
        this.store.updateAlert(alert.id, { state: "expired", nextEscalationAt: null, deliverAfter: null, expiresAt: null }, now);
        this.router.broadcastUpdate({ id: alert.id, state: "expired", action: "expired" });
    }

    private tokenMatches(alert: AlertRow, given: string | undefined): boolean {
        if (given === undefined) return true;
        if (!alert.ackToken) return false;
        const a = Buffer.from(alert.ackToken);
        const b = Buffer.from(given);
        return a.length === b.length && timingSafeEqual(a, b);
    }

    acknowledge(ids: string[], action: AckAction, ctx: AckContext): AlertRow[] {
        const now = this.now();
        const out: AlertRow[] = [];
        let runnable: string | null = null;
        for (const id of ids) {
            const alert = this.store.getAlert(id);
            if (!alert) continue;
            if (!this.tokenMatches(alert, ctx.ackToken)) {
                Log.warn("Alert ack rejected: wrong ack token", { alert: id, via: ctx.via });
                continue;
            }
            const open = OPEN_STATES.includes(alert.state);
            if (open && action === "ack") runnable = id;
            if (!open) {
                this.router.broadcastUpdate({ id, state: alert.state, action, ...(ctx.deviceId ? { deviceId: ctx.deviceId } : {}) });
                out.push(alert);
                continue;
            }
            let updated: AlertRow;
            let snoozedUntil: number | undefined;
            if (action === "snooze") {
                snoozedUntil = now + (ctx.snoozeMs ?? DEFAULT_SNOOZE_MS);
                updated = this.store.updateAlert(id, { state: "snoozed", deliverAfter: snoozedUntil, nextEscalationAt: null, expiresAt: null, escalationStep: 0 }, now)!;
            } else {
                const watcher = alert.watcherId ? this.store.getWatcher(alert.watcherId) : undefined;
                const cooldown = action === "dismiss" ? now + Math.max(HOUR, (watcher?.cooldownMs ?? 900_000) * 4) : undefined;
                updated = this.store.updateAlert(id, { state: "acked", nextEscalationAt: null, deliverAfter: null, expiresAt: null, ...(cooldown ? { cooldownUntil: cooldown } : {}) }, now)!;
            }
            this.store.insertAck({ alertId: id, deviceId: ctx.deviceId ?? null, via: ctx.via, action, snoozeUntil: snoozedUntil ?? null, at: now });
            this.router.broadcastUpdate({ id, state: updated.state, action, ...(ctx.deviceId ? { deviceId: ctx.deviceId } : {}), ...(snoozedUntil ? { snoozedUntil } : {}) });
            out.push(updated);
        }
        if (ctx.suggestionId && ids.length === 1 && runnable === ids[0]) void this.runSuggestion(ids[0], ctx.suggestionId, "owner");
        return out;
    }

    async runSuggestion(alertId: string, suggestionId: string, mode: "owner" | "auto"): Promise<SuggestionOutcome> {
        const alert = this.store.getAlert(alertId);
        const suggestion = alert?.suggestions.find(x => x.id === suggestionId);
        if (!alert || !suggestion) return { ok: false, status: "unknown_suggestion" };
        const watcher = alert.watcherId ? this.store.getWatcher(alert.watcherId) : undefined;
        if (!watcher || !this.runAction) return { ok: false, status: "unavailable" };
        const prior = this.store.listActions(alertId).find(a => a.suggestionId === suggestionId && a.status !== "failed");
        if (prior) return { ok: false, status: "already_run" };
        const rowId = this.store.insertAction({ alertId, suggestionId, tool: suggestion.tool, params: suggestion.params, mode, status: "running", at: this.now() });
        const action: WatcherAction = { tool: suggestion.tool, params: JSON.parse(JSON.stringify(suggestion.params)), on: "alert" };
        try {
            await this.runAction(watcher, action, alert);
            this.store.finishAction(rowId, "done");
            return { ok: true, status: "done" };
        } catch (err: any) {
            this.store.finishAction(rowId, "failed", err?.message ?? String(err));
            Log.warn("Suggested action failed", { alert: alertId, tool: suggestion.tool, error: err?.message ?? String(err) });
            return { ok: false, status: "failed" };
        }
    }

    private autoAct(watcher: WatcherRow, event: StoredEvent, alert: AlertRow): void {
        const settings = this.settings();
        if (!settings.autoAct.enabled || alert.suggestions.length === 0) return;
        const ctx = { critical: alert.breakQuiet && alert.urgency >= 3, trusted: !event.untrusted && event.taintSources.length === 0, watcherId: watcher.id, kind: event.kind };
        for (const suggestion of alert.suggestions) {
            if (!autoActAllowed(settings.autoAct, ctx, suggestion)) continue;
            if (this.store.countAutoActionsSince(suggestion.tool, suggestion.params, this.now() - AUTO_ACT_WINDOW_MS) > 0) {
                Log.warn("Auto-action skipped: rate limit", { alert: alert.id, tool: suggestion.tool });
                continue;
            }
            Log.info("Auto-action running", { alert: alert.id, tool: suggestion.tool, label: suggestion.label });
            void this.runSuggestion(alert.id, suggestion.id, "auto").then(outcome => {
                const note = outcome.ok ? `Auto-action done: ${suggestion.label}` : `Auto-action failed: ${suggestion.label}`;
                const fresh = this.store.getAlert(alert.id);
                if (!fresh) return;
                const updated = this.store.updateAlert(alert.id, { body: `${fresh.body}\n${note}`.trim() }, this.now())!;
                this.router.broadcastUpdate({ id: alert.id, state: updated.state, action: "updated", body: updated.body });
            });
        }
    }

    markShown(alertId: string, deviceId: string | null): void {
        this.store.markShown(alertId, deviceId, this.now());
    }

    pendingList(): AlertRow[] {
        return this.store.listOpen(OWNER).filter(a => a.state !== "snoozed" && !a.held);
    }

    sendPending(device: DeviceInfo): number {
        const alerts = this.pendingList();
        if (alerts.length === 0) return 0;
        const now = this.now();
        if (!this.router.pendingFor(device, alerts, randomUUID())) return 0;
        for (const alert of alerts) {
            if (alert.state === "pending" && alert.urgency >= 2) {
                this.store.insertDelivery({ alertId: alert.id, channel: device.type === "desktop" ? "desktop" : "mobile", deviceId: device.deviceId, step: 0, sentAt: now });
                this.store.updateAlert(alert.id, { state: "delivered" }, now);
            }
        }
        return alerts.length;
    }

    raiseSystem(watcher: WatcherRow, kind: string, key: string, facts: Record<string, string | number | boolean>, resolves = false): IngestResult {
        const now = this.now();
        const event: NewEvent = {
            source: "system", kind, dedupeKey: `${key}:${now}:${randomUUID().slice(0, 8)}`, occurredAt: now,
            subject: clean(`${kind} ${watcher.name}`, 160), facts, untrusted: false, taintSources: [], severityHint: 1, alertKey: key, resolves,
        };
        return this.ingest({ ...watcher, rules: {}, maxUrgency: 1, defaultUrgency: 1, breakQuiet: false, oneShot: false }, [event]);
    }
}

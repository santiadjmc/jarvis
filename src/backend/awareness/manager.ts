import { randomUUID } from "node:crypto";
import Log from "../Log";
import { evaluate } from "./rules";
import { AlertRouter, type DeviceInfo } from "./router";
import { inQuietHours, quietEnd, type AwarenessSettings } from "./settings";
import type { AwarenessStore } from "./store";
import { clean, render, type RenderContext } from "./text";
import type { AckAction, AlertRow, NewEvent, StoredEvent, Urgency, WatcherAction, WatcherRow } from "./types";
import { OPEN_STATES } from "./types";

export const OWNER = "owner";

const HOUR = 3_600_000;
const DIGEST_TTL_MS = 24 * HOUR;
const MAX_EVENT_REFS = 50;
const DEFAULT_SNOOZE_MS = 15 * 60_000;

export type ActionRunner = (watcher: WatcherRow, action: WatcherAction, alert: AlertRow) => Promise<void> | void;

export interface ManagerDeps {
    store: AwarenessStore;
    router: AlertRouter;
    settings: () => AwarenessSettings;
    now?: () => number;
    runAction?: ActionRunner;
    onWatcherDone?: (watcherId: string) => void;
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

    constructor(deps: ManagerDeps) {
        this.store = deps.store;
        this.router = deps.router;
        this.settings = deps.settings;
        this.now = deps.now ?? Date.now;
        this.runAction = deps.runAction;
        this.onWatcherDone = deps.onWatcherDone;
    }

    private mayBreakQuiet(watcher: WatcherRow | undefined, urgency: number): boolean {
        return !!watcher && watcher.breakQuiet && watcher.origin !== "external" && urgency >= 3;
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
                else if (verdict.urgency >= 2 && inQuietHours(now, settings.quietHours) && !this.mayBreakQuiet(watcher, verdict.urgency)) delivery = "held until quiet hours end";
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
            const outcome = this.process(watcher, { ...stored, alertKey: event.alertKey, resolves: event.resolves }, result);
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
                ...(raised ? { urgency, title: rendered.title, body: rendered.body, spoken: rendered.spoken, breakQuiet: this.mayBreakQuiet(watcher, urgency) } : {}),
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
        const critical = this.mayBreakQuiet(watcher, wanted);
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
        if (urgency >= 2 && inQuietHours(now, settings.quietHours) && !critical) {
            held = true;
            deliverAfter = quietEnd(now, settings.quietHours);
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
            expiresAt: null,
            cooldownUntil: opts.cooldown && watcher.cooldownMs > 0 ? now + watcher.cooldownMs : null,
        });
        const decision = `${held ? "held for quiet hours" : "alert"} u${urgency}${note ? `; ${note}` : ""}`;
        this.store.markEvent(event.id, "alerted", decision, alert.id);
        result.alerts.push(alert.id);
        if (held) return alert;
        const started = this.startLadder(alert, now);
        if (urgency >= 2) this.deliver(started, 0);
        return this.store.getAlert(alert.id)!;
    }

    private startLadder(alert: AlertRow, now: number): AlertRow {
        const s = this.settings();
        const patch = alert.urgency >= 3
            ? { nextEscalationAt: now + s.ladder.allDevicesAfterMs, expiresAt: now + s.ladder.expireAfterMs, escalationStep: 0 }
            : alert.urgency === 2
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
            for (const name of this.router.deliverChannels(alert)) {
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
            if (alert.escalationStep === 0) {
                const next = alert.nextEscalationAt - s.ladder.allDevicesAfterMs + s.ladder.extraChannelsAfterMs;
                this.deliver(alert, 1);
                const updated = this.store.updateAlert(alert.id, { escalationStep: 1, nextEscalationAt: next > now ? next : now + 1000 }, now)!;
                this.router.broadcastUpdate({ id: alert.id, state: updated.state, action: "escalated" });
            } else {
                this.store.updateAlert(alert.id, { escalationStep: alert.escalationStep + 1, nextEscalationAt: null }, now);
            }
        }
    }

    private expire(alert: AlertRow, now: number): void {
        if (alert.urgency >= 3) {
            const folded = this.store.updateAlert(alert.id, { urgency: 1, state: "delivered", nextEscalationAt: null, expiresAt: now + DIGEST_TTL_MS, breakQuiet: false }, now)!;
            this.router.broadcastUpdate({ id: alert.id, state: folded.state, action: "expired", urgency: 1 });
            return;
        }
        this.store.updateAlert(alert.id, { state: "expired", nextEscalationAt: null, deliverAfter: null, expiresAt: null }, now);
        this.router.broadcastUpdate({ id: alert.id, state: "expired", action: "expired" });
    }

    acknowledge(ids: string[], action: AckAction, ctx: AckContext): AlertRow[] {
        const now = this.now();
        const out: AlertRow[] = [];
        for (const id of ids) {
            const alert = this.store.getAlert(id);
            if (!alert) continue;
            const open = OPEN_STATES.includes(alert.state);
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
        return out;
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

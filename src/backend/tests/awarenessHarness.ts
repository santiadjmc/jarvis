import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../db/connection";
import { AlertManager, type ActionRunner } from "../awareness/manager";
import { AlertRouter, PresenceTable, type AlertTransport, type DeviceInfo } from "../awareness/router";
import { loadSettings, type AwarenessSettings } from "../awareness/settings";
import { AwarenessStore, type NewWatcher } from "../awareness/store";
import type { NewEvent, WatcherRow } from "../awareness/types";

export interface Sent {
    connectionId: string;
    frame: Record<string, any>;
}

export class FakeTransport implements AlertTransport {
    list: DeviceInfo[] = [];
    sent: Sent[] = [];

    add(connectionId: string, type: string, features: string[] = ["alerts"]): DeviceInfo {
        const d: DeviceInfo = { connectionId, deviceId: `dev-${connectionId}`, name: connectionId, type, features };
        this.list.push(d);
        return d;
    }

    remove(connectionId: string): void {
        this.list = this.list.filter(d => d.connectionId !== connectionId);
    }

    devices(): DeviceInfo[] {
        return this.list;
    }

    send(connectionId: string, frame: Record<string, unknown>): boolean {
        if (!this.list.some(d => d.connectionId === connectionId)) return false;
        this.sent.push({ connectionId, frame });
        return true;
    }

    to(connectionId: string, type?: string): Sent[] {
        return this.sent.filter(s => s.connectionId === connectionId && (!type || s.frame.type === type));
    }

    ofType(type: string): Sent[] {
        return this.sent.filter(s => s.frame.type === type);
    }
}

export const NOON = new Date(2026, 11, 23, 12, 0, 0).getTime();
export const TWO_AM = new Date(2026, 11, 24, 2, 0, 0).getTime();
export const MIN = 60_000;

export interface Harness {
    db: DatabaseSync;
    store: AwarenessStore;
    transport: FakeTransport;
    presence: PresenceTable;
    router: AlertRouter;
    manager: AlertManager;
    clock: { now: number };
    actions: Array<{ watcher: string; tool: string; params: Record<string, unknown> }>;
    settings: AwarenessSettings;
    watcher(input?: Partial<NewWatcher>): WatcherRow;
}

export function harness(opts: { now?: number; stored?: Record<string, unknown>; runAction?: ActionRunner } = {}): Harness {
    const db = openDatabase(":memory:");
    const store = new AwarenessStore(() => db);
    const transport = new FakeTransport();
    const presence = new PresenceTable();
    const clock = { now: opts.now ?? NOON };
    const settings = loadSettings({}, { criticalClasses: [], ...(opts.stored ?? {}) });
    const router = new AlertRouter(transport, presence, () => settings, () => clock.now);
    const actions: Harness["actions"] = [];
    const manager = new AlertManager({
        store, router, settings: () => settings, now: () => clock.now,
        runAction: opts.runAction ?? ((w, a) => { actions.push({ watcher: w.id, tool: a.tool, params: a.params }); }),
    });
    return {
        db, store, transport, presence, router, manager, clock, actions, settings,
        watcher(input = {}) {
            return store.insertWatcher({
                name: "Test watcher", kind: "port", spec: { host: "127.0.0.1", port: 80 }, intervalMs: 30_000, defaultUrgency: 2, maxUrgency: 3,
                rules: { byKind: { "service.down": 3, "service.recovered": 2 } }, cooldownMs: 15 * MIN, ...input,
            }, clock.now);
        },
    };
}

let counter = 0;

export function event(over: Partial<NewEvent> = {}): NewEvent {
    counter += 1;
    return {
        source: "port", kind: "service.down", dedupeKey: `k${counter}`, occurredAt: NOON, subject: "x is down",
        facts: { name: "Test watcher", host: "127.0.0.1", port: 80, failures: 3, detail: "port 80 closed" },
        untrusted: false, taintSources: [], severityHint: 3, alertKey: "svc:test", ...over,
    };
}

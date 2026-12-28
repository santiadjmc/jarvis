import Log from "../Log";
import authService from "../auth/AuthService";
import { recordToolAudit, summarize } from "../audit/toolAudit";
import connectionManager from "../server/ws/ConnectionManager";
import deviceRegistry from "../server/ws/DeviceRegistry";
import toolRegistry from "../tools/registry";
import { defaultDeps, type AdapterDeps } from "./adapters";
import { seedBuiltins } from "./builtins";
import { EchoAnnouncer, echoConfig } from "./echo";
import { AlertManager, type ActionRunner } from "./manager";
import { buildRungs } from "./rungs";
import { AlertRouter, PresenceTable, type AlertTransport, type DeviceInfo, type Presence } from "./router";
import { SourceRunner } from "./runner";
import { loadSettings } from "./settings";
import { AwarenessStore, awarenessStore } from "./store";
import type { TelephonyProvider } from "./telephony";
import type { AckAction } from "./types";
import type { AuthenticatedClient } from "../types/ws";

export const POLL_TICK_MS = 2_000;
export const ALERT_TICK_MS = 1_000;

export function connectionDevice(client: AuthenticatedClient): DeviceInfo {
    const deviceId = deviceRegistry.getDeviceId(client.id) ?? `conn:${client.id.slice(0, 8)}`;
    const features = Array.isArray(client.metadata.features) ? (client.metadata.features as string[]) : [];
    return {
        connectionId: client.id,
        deviceId,
        name: typeof client.metadata.deviceName === "string" ? client.metadata.deviceName : deviceId,
        type: typeof client.metadata.deviceType === "string" ? (client.metadata.deviceType as string) : "unknown",
        features,
    };
}

export class WsTransport implements AlertTransport {
    devices(): DeviceInfo[] {
        return connectionManager.getAll()
            .filter(c => c.ws.readyState === 1 && c.metadata.channel !== "telegram" && authService.hasPermission(c.apiKeyId, "admin:*"))
            .map(connectionDevice);
    }

    send(connectionId: string, frame: Record<string, unknown>): boolean {
        return connectionManager.send(connectionId, JSON.stringify(frame));
    }
}

export function ownerActionRunner(): ActionRunner {
    return async (watcher, action, alert) => {
        const spec = toolRegistry.get(action.tool);
        if (!spec || spec.runtime === "device" || spec.alwaysAsk) {
            Log.warn("Watcher action skipped: tool is not available to watchers", { watcher: watcher.id, tool: action.tool });
            return;
        }
        const requestId = `watcher:${watcher.id}:${alert.id}`;
        const result = await toolRegistry.execute(action.tool, action.params, { clientId: `watcher:${watcher.id}`, requestId });
        recordToolAudit({
            level: "watcher", tool: action.tool, args: action.params, approval: "auto", success: result.success,
            summary: summarize(result.success ? result.data : result.error), requestId, durationMs: result.executionTimeMs,
        });
    };
}

export interface EngineOptions {
    store?: AwarenessStore;
    transport?: AlertTransport;
    deps?: AdapterDeps;
    runAction?: ActionRunner;
    echo?: EchoAnnouncer;
    telephony?: TelephonyProvider;
}

export class AwarenessEngine {
    readonly presence = new PresenceTable();
    readonly router: AlertRouter;
    readonly manager: AlertManager;
    readonly runner: SourceRunner;
    private pollTimer: NodeJS.Timeout | null = null;
    private alertTimer: NodeJS.Timeout | null = null;
    private pollBusy = false;

    readonly store: AwarenessStore;

    constructor(opts: EngineOptions = {}) {
        this.store = opts.store ?? awarenessStore();
        const transport = opts.transport ?? new WsTransport();
        this.router = new AlertRouter(transport, this.presence, () => loadSettings());
        const echo = opts.echo ?? new EchoAnnouncer(echoConfig());
        const rungs = buildRungs({ router: this.router, echo, telephony: opts.telephony });
        this.manager = new AlertManager({ store: this.store, router: this.router, settings: () => loadSettings(), runAction: opts.runAction ?? ownerActionRunner(), rungs });
        this.runner = new SourceRunner({ store: this.store, manager: this.manager, deps: opts.deps ?? defaultDeps() });
    }

    start(): void {
        if (this.pollTimer) return;
        if (!loadSettings().enabled) {
            Log.info("Awareness engine disabled");
            return;
        }
        const seeded = seedBuiltins(this.store);
        if (seeded.length > 0) Log.info("Built-in watchers created", { ids: seeded });
        this.pollTimer = setInterval(() => {
            if (this.pollBusy) return;
            this.pollBusy = true;
            this.runner.tick().catch(err => Log.warn("Watcher tick failed", { error: err?.message ?? String(err) })).finally(() => { this.pollBusy = false; });
        }, POLL_TICK_MS);
        this.alertTimer = setInterval(() => {
            try {
                this.manager.tick();
            } catch (err: any) {
                Log.warn("Alert tick failed", { error: err?.message ?? String(err) });
            }
        }, ALERT_TICK_MS);
        this.pollTimer.unref();
        this.alertTimer.unref();
        Log.info("Awareness engine started", { watchers: this.store.listWatchers().filter(w => w.enabled).length });
    }

    stop(): void {
        if (this.pollTimer) clearInterval(this.pollTimer);
        if (this.alertTimer) clearInterval(this.alertTimer);
        this.pollTimer = null;
        this.alertTimer = null;
    }

    onHello(client: AuthenticatedClient): void {
        if (!loadSettings().enabled) return;
        const device = connectionDevice(client);
        if (!device.features.includes("alerts")) return;
        this.manager.sendPending(device);
    }

    onPresence(client: AuthenticatedClient, presence: Omit<Presence, "at">): void {
        this.presence.set(client.id, { ...presence, at: Date.now() });
    }

    onDisconnect(clientId: string): void {
        this.presence.drop(clientId);
    }

    onAck(client: AuthenticatedClient, ids: string[], action: AckAction, snoozeMs?: number, ackToken?: string): void {
        const device = connectionDevice(client);
        this.manager.acknowledge(ids, action, { deviceId: device.deviceId, via: action === "open" ? "open" : "tap", snoozeMs, ackToken });
    }

    onShown(client: AuthenticatedClient, alertId: string): void {
        this.manager.markShown(alertId, connectionDevice(client).deviceId);
    }
}

let shared: AwarenessEngine | null = null;

export function awareness(): AwarenessEngine {
    if (!shared) shared = new AwarenessEngine();
    return shared;
}

export function resetAwarenessForTests(): void {
    shared?.stop();
    shared = null;
}

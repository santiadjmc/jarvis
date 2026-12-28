import type { AlertRow } from "./types";
import type { AwarenessSettings } from "./settings";

export interface DeviceInfo {
    connectionId: string;
    deviceId: string;
    name: string;
    type: string;
    features: string[];
}

export interface AlertTransport {
    devices(): DeviceInfo[];
    send(connectionId: string, frame: Record<string, unknown>): boolean;
}

export interface AlertChannel {
    name: string;
    ready(): boolean;
    send(alert: AlertRow): void | Promise<boolean>;
    sendText?(text: string): Promise<boolean>;
}

export interface Presence {
    state: "active" | "idle" | "locked" | "background";
    focused: boolean;
    idleMs: number;
    dnd: boolean;
    screenOn?: boolean;
    charging?: boolean;
    battery?: number;
    at: number;
}

export class PresenceTable {
    private readonly entries = new Map<string, Presence>();

    set(connectionId: string, presence: Presence): void {
        this.entries.set(connectionId, presence);
    }

    get(connectionId: string, now: number, ttlMs: number): Presence | undefined {
        const p = this.entries.get(connectionId);
        if (!p || now - p.at > ttlMs) return undefined;
        return p;
    }

    drop(connectionId: string): void {
        this.entries.delete(connectionId);
    }

    clear(): void {
        this.entries.clear();
    }
}

export const ALERTS_FEATURE = "alerts";

export function isDesktop(device: DeviceInfo): boolean {
    return device.type === "desktop";
}

export function supportsAlerts(device: DeviceInfo): boolean {
    return device.features.includes(ALERTS_FEATURE);
}

export function rankScore(device: DeviceInfo, presence: Presence | undefined): number {
    if (isDesktop(device)) {
        if (presence && presence.state === "active" && presence.focused && presence.idleMs < 120_000) return 0;
        if (presence && presence.state === "active") return 3;
        if (!presence) return 3.5;
        return 4;
    }
    if (presence) {
        if (presence.screenOn !== false && presence.state === "active") return 1;
        if (presence.screenOn !== false && presence.state !== "locked") return 2;
        return 4.5;
    }
    return 2;
}

export function alertPayload(alert: AlertRow, route: { speak: boolean; overlay: boolean; fullScreen: boolean }): Record<string, unknown> {
    return {
        id: alert.id,
        alertKey: alert.alertKey,
        urgency: alert.urgency,
        title: alert.title,
        body: alert.body,
        ...(alert.spoken ? { spoken: alert.spoken } : {}),
        ...(alert.watcherId ? { watcherId: alert.watcherId } : {}),
        eventCount: alert.eventCount,
        createdAt: alert.createdAt,
        updatedAt: alert.updatedAt,
        ...(alert.expiresAt ? { expiresAt: alert.expiresAt } : {}),
        state: alert.state,
        ...(alert.breakQuiet ? { critical: true } : {}),
        requireAck: alert.urgency >= 3,
        ...(alert.ackToken ? { ackToken: alert.ackToken } : {}),
        ...(alert.suggestions.length > 0 ? { suggestions: alert.suggestions.map(x => ({ id: x.id, label: x.label })) } : {}),
        actions: ["ack", "snooze", "open"],
        route,
    };
}

export class AlertRouter {
    private readonly channels = new Map<string, AlertChannel>();

    constructor(
        private readonly transport: AlertTransport,
        readonly presence: PresenceTable,
        private readonly settings: () => AwarenessSettings,
        private readonly now: () => number = Date.now,
    ) {}

    devices(): DeviceInfo[] {
        return this.transport.devices();
    }

    addChannel(channel: AlertChannel): void {
        this.channels.set(channel.name, channel);
    }

    removeChannel(name: string): void {
        this.channels.delete(name);
    }

    deliverChannels(alert: AlertRow): string[] {
        const reached: string[] = [];
        for (const channel of this.channels.values()) {
            if (!channel.ready()) continue;
            channel.send(alert);
            reached.push(channel.name);
        }
        return reached;
    }

    async deliverChannel(name: string, alert: AlertRow): Promise<boolean> {
        const channel = this.channels.get(name);
        if (!channel || !channel.ready()) return false;
        const sent = await channel.send(alert);
        return sent !== false;
    }

    channelReady(name: string): boolean {
        return this.channels.get(name)?.ready() === true;
    }

    deliverDigest(frame: Record<string, unknown>, text: string): { devices: number; channels: string[] } {
        const best = this.ranked(1).slice(0, 1);
        let devices = 0;
        for (const device of best) if (this.transport.send(device.connectionId, frame)) devices++;
        const channels: string[] = [];
        for (const channel of this.channels.values()) {
            if (!channel.ready() || !channel.sendText) continue;
            void channel.sendText(text);
            channels.push(channel.name);
        }
        return { devices, channels };
    }

    sendTo(connectionId: string, frame: Record<string, unknown>): boolean {
        return this.transport.send(connectionId, frame);
    }

    presenceOf(device: DeviceInfo): Presence | undefined {
        return this.presence.get(device.connectionId, this.now(), this.settings().presenceTtlMs);
    }

    ranked(alertUrgency: number): DeviceInfo[] {
        const list = this.devices().filter(supportsAlerts);
        const usable = alertUrgency <= 2 ? list.filter(d => this.presenceOf(d)?.dnd !== true) : list;
        return usable
            .map((d, i) => ({ d, i, score: rankScore(d, this.presenceOf(d)) }))
            .sort((a, b) => a.score - b.score || a.i - b.i)
            .map(x => x.d);
    }

    best(alertUrgency: number): DeviceInfo | undefined {
        return this.ranked(alertUrgency)[0];
    }

    private routeFor(alert: AlertRow, device: DeviceInfo, step: number): { speak: boolean; overlay: boolean; fullScreen: boolean } {
        if (alert.urgency < 3) return { speak: false, overlay: false, fullScreen: false };
        const p = this.presenceOf(device);
        const here = !p || p.state === "active";
        return { speak: !!alert.spoken && (step >= 1 || here), overlay: true, fullScreen: !isDesktop(device) };
    }

    deliver(alert: AlertRow, step: number): DeviceInfo[] {
        const targets = step === 0 ? this.ranked(alert.urgency).slice(0, 1) : this.devices().filter(supportsAlerts);
        const sent: DeviceInfo[] = [];
        for (const device of targets) {
            const frame = { type: "alert", ...alertPayload(alert, this.routeFor(alert, device, step)), step };
            if (this.transport.send(device.connectionId, frame)) sent.push(device);
        }
        return sent;
    }

    legacyCopies(alert: AlertRow, frameId: string): DeviceInfo[] {
        if (alert.urgency < 2) return [];
        const sent: DeviceInfo[] = [];
        for (const device of this.devices().filter(d => !supportsAlerts(d))) {
            const frame = {
                type: "proactive_message",
                id: frameId,
                message: { id: alert.id, title: alert.title, firedAt: alert.createdAt, status: "ok", content: alert.body },
            };
            if (this.transport.send(device.connectionId, frame)) sent.push(device);
        }
        return sent;
    }

    broadcastUpdate(frame: Record<string, unknown>): void {
        for (const device of this.devices().filter(supportsAlerts)) this.transport.send(device.connectionId, { type: "alert_update", ...frame });
    }

    pendingFor(device: DeviceInfo, alerts: AlertRow[], frameId: string): boolean {
        const payloads = alerts.map(a => alertPayload(a, { speak: false, overlay: a.urgency >= 3, fullScreen: false }));
        return this.transport.send(device.connectionId, { type: "alert_pending", id: frameId, alerts: payloads });
    }
}

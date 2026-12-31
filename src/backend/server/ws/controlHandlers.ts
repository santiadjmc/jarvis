import Log from "../../Log";
import authService from "../../auth/AuthService";
import connectionManager from "./ConnectionManager";
import deviceRegistry from "./DeviceRegistry";
import messageRouter from "./MessageRouter";
import resultBroker from "../../tools/ResultBroker";
import { activeSessions, endSession, endSessions, isKilled, killState, noteDeviceKill, startSession, switchOff, switchOn } from "../../control/sessions";
import { ingestDeviceAudit } from "../../control/deviceAudit";
import { recordNotificationChoice } from "../../control/notificationActions";
import type { ChainRecord } from "../../control/auditChain";

function stateFrame(requestId?: string, error?: string): string {
    const kill = killState();
    return JSON.stringify({
        type: "control_state", id: crypto.randomUUID(), requestId,
        killedAll: kill.all !== null, killedDevices: Object.keys(kill.devices),
        sessions: activeSessions().map(s => ({ id: s.id, deviceId: s.deviceId, scopes: s.scopes, maxRisk: s.maxRisk, startedAt: s.startedAt, expiresAt: s.expiresAt, startedBy: s.startedBy })),
        error,
    });
}

export function pushRevoke(target: string | "all", kill: boolean, reason: string, sessionId?: string): void {
    const devices = target === "all" ? deviceRegistry.list().map(d => d.id) : [target];
    for (const deviceId of devices) {
        const connection = deviceRegistry.resolveConnection(deviceId);
        if (!connection || deviceRegistry.getDeviceId(connection) !== deviceId) continue;
        connectionManager.send(connection, JSON.stringify({ type: "control_revoke", id: crypto.randomUUID(), deviceId, sessionId, kill, reason }));
        if (kill) resultBroker.failForDevice(deviceId, "Device control was switched off.", 0);
    }
}

export function broadcastControlState(): void {
    connectionManager.broadcast(stateFrame());
}

export function watchControl(intervalMs = 1500): () => void {
    let last = JSON.stringify(killState());
    const timer = setInterval(() => {
        try {
            const nowState = killState();
            const serialized = JSON.stringify(nowState);
            if (serialized === last) return;
            const before = JSON.parse(last) as typeof nowState;
            last = serialized;
            if (nowState.all !== null && before.all === null) pushRevoke("all", true, "kill_switch");
            for (const id of Object.keys(nowState.devices)) if (!(id in before.devices)) pushRevoke(id, true, "kill_switch");
            broadcastControlState();
        } catch (err: any) {
            Log.warn("Control watcher failed", { error: err.message });
        }
    }, intervalMs);
    timer.unref();
    return () => clearInterval(timer);
}

export function sendKillIfNeeded(connectionId: string, deviceId: string): void {
    if (!isKilled(deviceId)) return;
    connectionManager.send(connectionId, JSON.stringify({ type: "control_revoke", id: crypto.randomUUID(), deviceId, kill: true, reason: "kill_switch" }));
}

export function registerControlHandlers(): void {
    const deny = (clientId: string, requestId: string) => {
        connectionManager.send(clientId, JSON.stringify({ type: "error", id: crypto.randomUUID(), code: "PERMISSION_DENIED", message: "Only the owner key can control device sessions.", requestId }));
    };

    messageRouter.register("control_command", (client, message) => {
        if (message.type !== "control_command") return;
        if (!authService.hasPermission(client.apiKeyId, "admin:*")) return deny(client.id, message.id);
        const fallbackDevice = deviceRegistry.getDeviceId(client.id);
        const target = message.deviceId ?? fallbackDevice;
        let error: string | undefined;
        switch (message.action) {
            case "status":
                break;
            case "start": {
                if (!target) { error = "No target device."; break; }
                const res = startSession({ deviceId: target, scopes: message.scopes, maxRisk: message.maxRisk, ttlMs: message.ttlMs, startedBy: "ui", ref: message.ref });
                if (!res.ok) error = res.error;
                break;
            }
            case "stop":
                if (message.sessionId) {
                    if (endSession(message.sessionId, "owner_stop")) pushRevoke(target ?? "all", false, "owner_stop", message.sessionId);
                } else {
                    const ended = endSessions(target, "owner_stop");
                    if (ended.length) pushRevoke(target ?? "all", false, "owner_stop");
                }
                break;
            case "off":
                switchOff(target ?? "all");
                pushRevoke(target ?? "all", true, "kill_switch");
                break;
            case "on":
                switchOn(target ?? "all");
                break;
        }
        connectionManager.send(client.id, stateFrame(message.id, error));
        if (message.action !== "status") broadcastControlState();
    });

    messageRouter.register("device_control_state", (client, message) => {
        if (message.type !== "device_control_state") return;
        const deviceId = deviceRegistry.getDeviceId(client.id);
        if (!deviceId) return;
        noteDeviceKill(deviceId, message.killed);
        Log.warn("Device reported its kill switch", { deviceId, killed: message.killed, source: message.source });
        if (message.killed) resultBroker.failForDevice(deviceId, "Device control was switched off on the device.", 0);
        broadcastControlState();
    });

    messageRouter.register("notification_action", (client, message) => {
        if (message.type !== "notification_action") return;
        const deviceId = deviceRegistry.getDeviceId(client.id);
        if (!deviceId) return;
        recordNotificationChoice({
            deviceId,
            ref: message.ref,
            event: message.event,
            action: message.action ?? null,
            reason: message.reason ?? null,
            title: message.title ?? "",
        });
        Log.info("Notification answered on the device", { deviceId, ref: message.ref, event: message.event, action: message.action ?? null });
    });

    messageRouter.register("audit_sync", (client, message) => {
        if (message.type !== "audit_sync") return;
        const deviceId = deviceRegistry.getDeviceId(client.id);
        if (!deviceId) return;
        const result = ingestDeviceAudit(deviceId, message.entries as ChainRecord[]);
        if (result.rejected) Log.warn("Device audit batch rejected", { deviceId, reason: result.rejected });
        connectionManager.send(client.id, JSON.stringify({ type: "audit_sync_ack", id: crypto.randomUUID(), requestId: message.id, accepted: result.accepted, lastSeq: result.lastSeq, rejected: result.rejected }));
    });
}

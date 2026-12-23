import { WebSocketServer as WSServer, WebSocket } from "ws";
import { v4 as uuid } from "uuid";
import type { IncomingMessage } from "http";
import type { Server } from "http";
import type { AuthenticatedClient } from "../../types/ws";
import connectionManager from "./ConnectionManager";
import deviceRegistry from "./DeviceRegistry";
import streamManager from "./StreamManager";
import aiOrchestrator from "../../ai";
import { validateMessage, decodeBearerSubprotocol, CLOSE_CODES, WS_SUBPROTOCOL, WS_BEARER_SUBPROTOCOL_PREFIX } from "../../../shared/protocol";
import MessageRouter from "./MessageRouter";
import authService from "../../auth/AuthService";
import Log from "../../Log";
import { originAllowed } from "../origins";
import { wsMaxPayloadBytes } from "../../attachments/limits";
import { AudioGuard, FloodGuard, audioLimits, floodLimits, peekId, peekType } from "./floodControl";
import { peekAudioRequestId } from "../../../shared/protocol";
import sttManager from "../../voice/SttSessions";
import speechManager from "../../voice/SpeechStreamer";
import voiceRegistry from "../../voice/registry";
import { getAutonomy } from "../../agent/autonomy";
import { awareness } from "../../awareness/engine";
import { loadSettings as loadAwarenessSettings } from "../../awareness/settings";

/** Close reason (max 123 bytes) for clients that still send ?key=. */
export const LEGACY_QUERY_KEY_MESSAGE = "Outdated client: ?key= is no longer accepted. Update the app so it sends Authorization: Bearer <key>.";

const MALFORMED_SUBPROTOCOL_KEY = "\u0000malformed-subprotocol-key";

const BASE_FEATURES = ["history", "models", "subagents", "proactive"];

export function serverFeatures(): string[] {
    const level = getAutonomy();
    const features = voiceRegistry.anyAvailable() ? [...BASE_FEATURES, "voice"] : [...BASE_FEATURES];
    if (loadAwarenessSettings().enabled) features.push("alerts");
    if (level !== "ask") features.push(`autonomy:${level}`);
    return features;
}

class JarvisWebSocketServer {
    private wss: WSServer | null = null;
    private readonly MAX_PAYLOAD = wsMaxPayloadBytes();
    private readonly MAX_AUTH_FAILURES = 10;
    private readonly AUTH_FAILURE_WINDOW_MS = 60000;
    private authFailures = new Map<string, { count: number; resetAt: number }>();

    /** Same policy as the HTTP CORS check (see server/origins.ts). */
    private originAllowed(origin: string): boolean {
        return originAllowed(origin);
    }

    isLockedOut(ip: string): boolean {
        const entry = this.authFailures.get(ip);
        return !!entry && Date.now() < entry.resetAt && entry.count >= this.MAX_AUTH_FAILURES;
    }

    clearAuthFailures(ip: string): void {
        this.authFailures.delete(ip);
    }

    private pruneAuthFailures(now: number): void {
        for (const [ip, entry] of this.authFailures) {
            if (now >= entry.resetAt) this.authFailures.delete(ip);
        }
    }

    registerAuthFailure(ip: string): boolean {
        const now = Date.now();
        if (this.authFailures.size > 1000) this.pruneAuthFailures(now);
        const entry = this.authFailures.get(ip);
        if (entry && now < entry.resetAt) {
            entry.count++;
            if (entry.count > this.MAX_AUTH_FAILURES) return false;
        } else {
            this.authFailures.set(ip, { count: 1, resetAt: now + this.AUTH_FAILURE_WINDOW_MS });
        }
        return true;
    }

    attach(server: Server): void {
        this.wss = new WSServer({
            server,
            path: "/ws",
            maxPayload: this.MAX_PAYLOAD,
            perMessageDeflate: false,
            handleProtocols: (protocols) => protocols.has(WS_SUBPROTOCOL) ? WS_SUBPROTOCOL : false,
        });

        this.wss.on("connection", (ws, req) => {
            try {
                this.handleConnection(ws, req);
            } catch (err: any) {
                Log.error("WS connection handler failed", err);
                try { ws.terminate(); } catch { /* already gone */ }
            }
        });
        Log.info("WebSocket server attached", { path: "/ws", maxPayload: this.MAX_PAYLOAD });
    }

    private handleConnection(ws: WebSocket, req: IncomingMessage): void {
        const remoteAddress = req.socket.remoteAddress || "unknown";

        const origin = req.headers.origin;
        if (origin && !this.originAllowed(origin)) {
            Log.warn("WS rejected: origin not allowed", { remoteAddress, origin });
            ws.close(4003, "Origin not allowed");
            return;
        }

        const apiKey = this.extractApiKey(req);
        if (!apiKey) {
            if (this.hasQueryKey(req)) {
                // Old clients put the key in ?key=; that was dropped on purpose (it leaks
                // into proxy logs and history), so tell them how to fix it.
                Log.warn("WS rejected: API key sent as ?key= query parameter; the client needs updating", { remoteAddress });
                ws.close(4001, LEGACY_QUERY_KEY_MESSAGE);
                return;
            }
            Log.warn("WS rejected: missing API key", { remoteAddress });
            ws.close(4001, "Missing API key: send it as an Authorization: Bearer header or a jarvis.bearer.<key> subprotocol");
            return;
        }

        // Check the lockout before validating, so a locked-out IP gets no oracle at all.
        if (this.isLockedOut(remoteAddress)) {
            Log.warn("WS rejected: too many failed auth attempts", { remoteAddress });
            ws.close(4002, "Too many failed attempts, slow down");
            return;
        }

        const authResult = authService.validateApiKey(apiKey);
        if (!authResult.success) {
            Log.warn("WS rejected: invalid API key", { remoteAddress, reason: authResult.error });
            if (!this.registerAuthFailure(remoteAddress)) {
                Log.warn("WS rejected: too many failed auth attempts", { remoteAddress });
                ws.close(4002, "Too many failed attempts, slow down");
                return;
            }
            ws.close(4003, authResult.error || "Invalid API key");
            return;
        }
        this.authFailures.delete(remoteAddress);

        const clientId = uuid();
        const client: AuthenticatedClient = {
            id: clientId,
            ws,
            apiKeyId: authResult.apiKeyId!,
            role: authResult.role!,
            connectedAt: Date.now(),
            lastActivityAt: Date.now(),
            isAlive: true,
            metadata: {},
        };

        connectionManager.register(client);
        this.sendJson(ws, { type: "connected", clientId, deviceId: null, serverTime: Date.now(), features: serverFeatures(), autonomy: getAutonomy(), admin: authService.hasPermission(client.apiKeyId, "admin:*") });
        void voiceRegistry.refresh().catch(() => undefined);

        const flood = new FloodGuard(floodLimits());
        const audio = new AudioGuard(audioLimits());
        ws.on("message", (data: Buffer, isBinary: boolean) => {
            if (isBinary) {
                this.handleAudioFrame(client, audio, data);
                return;
            }
            const raw = data.toString();
            const verdict = flood.check(peekType(raw));
            if (verdict.action === "drop") return;
            if (verdict.action === "close") {
                Log.warn("WS closed: sustained message flood", { clientId });
                ws.close(CLOSE_CODES.RATE_LIMITED, "Rate limit exceeded");
                return;
            }
            if (verdict.action === "reject") {
                if (verdict.reply) {
                    this.sendError(ws, "RATE_LIMITED", "Too many messages; slow down.", peekId(raw), verdict.retryAfterMs);
                }
                return;
            }
            this.handleTextMessage(client, raw);
        });

        ws.on("close", (code, reason) => {
            Log.info("WS closed", { clientId, code, reason: reason?.toString() });
            aiOrchestrator.dropClientTurns(clientId);
            streamManager.cancelByClient(clientId);
            sttManager.cancelClient(clientId);
            speechManager.cancelClient(clientId);
            awareness().onDisconnect(clientId);
            connectionManager.unregister(clientId);
        });

        ws.on("error", (err) => {
            Log.warn("WS error", { clientId, error: err.message });
            aiOrchestrator.dropClientTurns(clientId);
            streamManager.cancelByClient(clientId);
            sttManager.cancelClient(clientId);
            speechManager.cancelClient(clientId);
            awareness().onDisconnect(clientId);
            connectionManager.unregister(clientId);
        });

        ws.on("pong", () => {
            connectionManager.touch(clientId);
        });

        ws.on("ping", () => {
            connectionManager.touch(clientId);
        });
    }

    private handleTextMessage(client: AuthenticatedClient, raw: string): void {
        connectionManager.touch(client.id);
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            this.sendError(client.ws, "PARSE_ERROR", "Invalid JSON");
            return;
        }

        const result = validateMessage(parsed);
        if (!result.success) {
            this.sendError(client.ws, "VALIDATION_ERROR", result.error, this.bestEffortRequestId(parsed));
            return;
        }

        MessageRouter.route(client, result.data);
    }

    private handleAudioFrame(client: AuthenticatedClient, guard: AudioGuard, data: Buffer): void {
        connectionManager.touch(client.id);
        const verdict = guard.check(data.length);
        if (verdict.action === "allow") {
            MessageRouter.routeBinary(client, data);
            return;
        }
        if (verdict.action === "drop") return;
        if (verdict.action === "close") {
            Log.warn("WS closed: sustained audio flood", { clientId: client.id });
            client.ws.close(CLOSE_CODES.RATE_LIMITED, "Rate limit exceeded");
            return;
        }
        const requestId = peekAudioRequestId(data);
        const stopped = requestId !== undefined && sttManager.failRequest(client.id, requestId, "RATE_LIMITED", "Audio is arriving faster than allowed; the request was stopped.");
        if (!stopped && verdict.reply) {
            this.sendError(client.ws, "RATE_LIMITED", "Audio is arriving faster than allowed.", requestId, verdict.retryAfterMs);
        }
    }

    private bestEffortRequestId(parsed: unknown): string | undefined {
        if (!parsed || typeof parsed !== "object") return undefined;
        const id = (parsed as { id?: unknown }).id;
        return typeof id === "string" && id.length > 0 && id.length <= 128 ? id : undefined;
    }

    private hasQueryKey(req: IncomingMessage): boolean {
        try {
            return new URL(req.url || "/", "http://localhost").searchParams.has("key");
        } catch {
            return false;
        }
    }

    private extractApiKey(req: IncomingMessage): string | null {
        const authHeader = req.headers.authorization;
        if (authHeader?.startsWith("Bearer ")) return authHeader.slice(7);

        const offered = req.headers["sec-websocket-protocol"];
        if (typeof offered === "string") {
            const tokens = offered.split(",").map(t => t.trim());
            if (tokens.includes(WS_SUBPROTOCOL)) {
                const bearer = tokens.find(t => t.startsWith(WS_BEARER_SUBPROTOCOL_PREFIX));
                if (bearer) return decodeBearerSubprotocol(bearer) ?? MALFORMED_SUBPROTOCOL_KEY;
            }
        }

        return null;
    }

    sendJson(ws: WebSocket, data: unknown): void {
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(data));
        }
    }

    sendError(ws: WebSocket, code: string, message: string, requestId?: string, retryAfterMs?: number): void {
        this.sendJson(ws, { type: "error", id: uuid(), code, message, requestId, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
    }

    stop(): void {
        if (this.wss) {
            this.wss.close();
            this.wss = null;
        }
    }
}

const wsServer = new JarvisWebSocketServer();
export default wsServer;

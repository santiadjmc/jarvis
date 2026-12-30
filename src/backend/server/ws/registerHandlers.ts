import { memoryReembedder, warnIfNoEmbeddingRole } from "../../agent/Memory/reembed";
import { registerControlHandlers, sendKillIfNeeded } from "./controlHandlers";
import { v4 as uuid } from "uuid";
import aiOrchestrator from "../../ai";
import conversationManager from "../../ai/ConversationManager";
import modelManager from "../../ai/ModelManager";
import llmClient from "../../ai/LLMClient";
import messageRouter from "./MessageRouter";
import connectionManager from "./ConnectionManager";
import deviceRegistry from "./DeviceRegistry";
import streamManager from "./StreamManager";
import approvalBroker from "../../tools/ApprovalBroker";
import resultBroker from "../../tools/ResultBroker";
import authService from "../../auth/AuthService";
import ttsService from "../../voice/TtsService";
import sttManager from "../../voice/SttSessions";
import { handleTtsCancel, handleTtsRequest, handleVoiceCapabilities } from "../../voice/voiceHandlers";
import { getAutonomy, isAutoApproveEnabled, parseAutonomy, setAutoApprove, setAutonomy } from "../../agent/autonomy";
import { issueConnectToken } from "../../agent/Google/googleAuth";
import { subagentManager } from "../../agent/Subagent/subagentRunner";
import { ackProactive, pendingFor, wireEntry } from "../../agent/Scheduler/proactiveInbox";
import { ModelsApi } from "./modelsApi";
import { registerSessionHandlers } from "./sessionsApi";
import { registerDataHandlers } from "./dataApi";
import { awareness } from "../../awareness/engine";
import { telegram, type TelegramPatch } from "../../telegram/service";
import type { AuthenticatedClient } from "../../types/ws";
import Log from "../../Log";

export function registerMessageHandlers(): void {
    messageRouter.setAIHandler((client, message) => aiOrchestrator.handleChat(client, message));

    messageRouter.register("speak", (client, message) => {
        if (message.type !== "speak") return;
        if (!authService.hasPermission(client.apiKeyId, "voice:receive")) {
            Log.warn("Speak rejected: missing voice:receive permission", { clientId: client.id, role: client.role });
            connectionManager.send(client.id, JSON.stringify({
                type: "error",
                id: crypto.randomUUID(),
                code: "PERMISSION_DENIED",
                message: "This API key is not allowed to request speech.",
                requestId: message.id,
            }));
            return;
        }
        void (async () => {
            try {
                const synth = await ttsService.synthesize(message.text);
                if (!synth) {
                    connectionManager.send(client.id, JSON.stringify({
                        type: "error",
                        id: crypto.randomUUID(),
                        code: "TTS_UNAVAILABLE",
                        message: "Text-to-speech is not available.",
                        requestId: message.id,
                    }));
                    return;
                }
                connectionManager.send(client.id, JSON.stringify({
                    type: "voice",
                    id: crypto.randomUUID(),
                    requestId: message.id,
                    seq: 1,
                    final: true,
                    audio: synth.audio.toString("base64"),
                    format: synth.format,
                    sampleRate: synth.sampleRate,
                }));
            } catch (err: any) {
                Log.warn("Speak synthesis failed", { error: err.message });
                connectionManager.send(client.id, JSON.stringify({
                    type: "error",
                    id: crypto.randomUUID(),
                    code: "VOICE_ERROR",
                    message: "Speech synthesis failed.",
                    requestId: message.id,
                }));
            }
        })();
    });

    messageRouter.setBinaryHandler((client, data) => sttManager.onBinary(client, data));

    messageRouter.register("stt_start", (client, message) => {
        if (message.type === "stt_start") sttManager.start(client, message);
    });

    messageRouter.register("stt_stop", async (client, message) => {
        if (message.type === "stt_stop") await sttManager.stop(client, message);
    });

    messageRouter.register("stt_cancel", (client, message) => {
        if (message.type === "stt_cancel") sttManager.cancel(client.id, message.requestId);
    });

    messageRouter.register("tts_request", async (client, message) => {
        if (message.type === "tts_request") await handleTtsRequest(client, message);
    });

    messageRouter.register("tts_cancel", (client, message) => {
        if (message.type === "tts_cancel") handleTtsCancel(client, message);
    });

    messageRouter.register("voice_capabilities", async (client, message) => {
        if (message.type === "voice_capabilities") await handleVoiceCapabilities(client, message);
    });

    messageRouter.register("ping", (client, message) => {
        if (message.type !== "ping") return;
        connectionManager.send(client.id, JSON.stringify({
            type: "pong",
            id: message.id,
            timestamp: message.timestamp,
            serverTime: Date.now(),
        }));
    });

    messageRouter.register("cancel", (client, message) => {
        if (message.type === "cancel") {
            if (aiOrchestrator.cancelQueued(message.requestId, client.id)) return;
            const stream = streamManager.get(message.requestId);
            if (stream && stream.clientId !== client.id) {
                Log.warn("Cancel rejected: request belongs to another client", { clientId: client.id, requestId: message.requestId });
                return;
            }
            aiOrchestrator.cancelStream(message.requestId);
        }
    });

    messageRouter.register("barge_in", (client, message) => {
        if (message.type === "barge_in") aiOrchestrator.bargeIn(client, message.requestId, message.playedMs);
    });

    messageRouter.register("subagent_cancel", (client, message) => {
        if (message.type !== "subagent_cancel") return;
        if (!authService.hasPermission(client.apiKeyId, "tools:execute")) {
            Log.warn("Subagent cancel rejected: missing tools:execute permission", { clientId: client.id });
            return;
        }
        if (!subagentManager.cancel(message.runId, "Cancelled by user")) {
            Log.info("Subagent cancel ignored: run not active", { clientId: client.id, runId: message.runId });
        }
    });

    messageRouter.register("subagent_list", (client, message) => {
        if (message.type !== "subagent_list") return;
        if (!authService.hasPermission(client.apiKeyId, "tools:execute")) return;
        const runs = subagentManager.list({ status: message.status, limit: message.limit ?? 50 }).map(r => ({
            runId: r.id, parentRunId: r.parentRunId ?? undefined, agent: r.agent, status: r.status, mode: r.mode,
            model: r.model ?? undefined, task: r.task, result: r.result ?? undefined, error: r.error ?? undefined,
            createdAt: r.createdAt, startedAt: r.startedAt ?? undefined, finishedAt: r.finishedAt ?? undefined,
            usage: { promptTokens: r.promptTokens, completionTokens: r.completionTokens },
        }));
        connectionManager.send(client.id, JSON.stringify({ type: "subagent_list_response", id: uuid(), requestId: message.id, runs }));
    });

    const modelsApi = new ModelsApi({
        getRegistry: () => llmClient.getRegistry(),
        reload: () => {
            const before = llmClient.getEmbeddingId();
            llmClient.reload();
            modelManager.loadFromConfig();
            if (llmClient.getEmbeddingId() !== before) {
                if (!llmClient.getEmbeddingId()) warnIfNoEmbeddingRole();
                else void memoryReembedder.trigger("embedding-role-changed");
            }
        },
        hasPermission: (id, p) => authService.hasPermission(id, p),
        setSessionModel: (apiKeyId, sessionId, model) => conversationManager.setModelOverride(apiKeyId, sessionId, model),
        onDiscovered: (providerId, models) => modelManager.registerDiscovered(providerId, models),
    });
    for (const type of ["models_providers", "models_list", "models_roles", "model_select", "models_set_role"]) {
        messageRouter.register(type, async (client, message) => {
            const reply = await modelsApi.handle(message, client.apiKeyId);
            if (reply) connectionManager.send(client.id, JSON.stringify(reply));
        });
    }

    registerSessionHandlers();
    registerDataHandlers();

    messageRouter.register("tool_response", (client, message) => {
        if (message.type === "tool_response") {
            if (!authService.hasPermission(client.apiKeyId, "tools:execute")) {
                Log.warn("Tool response rejected: missing tools:execute permission", { clientId: client.id, role: client.role });
                connectionManager.send(client.id, JSON.stringify({
                    type: "error",
                    id: crypto.randomUUID(),
                    code: "PERMISSION_DENIED",
                    message: "This API key is not allowed to approve tool executions.",
                    requestId: message.id,
                }));
                return;
            }
            const outcome = approvalBroker.resolve(
                message.requestId, message.callId, message.action,
                client.id, client.apiKeyId, deviceRegistry.getDeviceId(client.id),
            );
            (outcome === "duplicate" ? Log.debug : Log.info).call(Log, "Tool response received", {
                clientId: client.id,
                requestId: message.requestId,
                callId: message.callId,
                action: message.action,
                outcome,
            });
        }
    });

    messageRouter.register("device_hello", (client, message) => {
        if (message.type !== "device_hello") return;
        const accepted = deviceRegistry.upsert(client.id, {
            deviceId: message.deviceId,
            deviceName: message.deviceName || "",
            deviceType: message.deviceType || "",
            capabilities: message.capabilities || [],
        }, client.apiKeyId);
        if (!accepted) {
            connectionManager.send(client.id, JSON.stringify({
                type: "error",
                id: crypto.randomUUID(),
                code: "DEVICE_ID_CONFLICT",
                message: "This device id is registered to a different API key.",
                requestId: message.id,
            }));
            return;
        }
        client.metadata.deviceId = message.deviceId;
        resultBroker.deviceReconnected(message.deviceId, client.apiKeyId);
        client.metadata.deviceName = message.deviceName || message.deviceId.slice(0, 8);
        client.metadata.deviceType = message.deviceType || "unknown";
        client.metadata.capabilities = message.capabilities || [];
        client.metadata.features = message.features || [];
        Log.info("Device hello", {
            clientId: client.id,
            deviceId: message.deviceId,
            deviceName: client.metadata.deviceName,
            deviceType: client.metadata.deviceType,
            capabilityCount: (message.capabilities || []).length,
        });
        sendPendingProactive(client);
        awareness().onHello(client);
        sendKillIfNeeded(client.id, message.deviceId);
    });

    registerAlertHandlers();
    registerControlHandlers();

    messageRouter.register("proactive_ack", (client, message) => {
        if (message.type !== "proactive_ack") return;
        const changed = ackProactive(client.apiKeyId, message.ids);
        Log.debug("Proactive messages acknowledged", { clientId: client.id, requested: message.ids.length, changed });
    });

    messageRouter.register("tool_execute_result", (client, message) => {
        if (message.type !== "tool_execute_result") return;
        const deviceId = deviceRegistry.getDeviceId(client.id);
        const outcome = resultBroker.resolve(client.id, message.requestId, message.callId, {
            success: message.success,
            data: message.data,
            error: message.error,
            executionTimeMs: message.executionTimeMs,
        }, deviceId, client.apiKeyId);
        (outcome === "duplicate" ? Log.debug : Log.info).call(Log, "Device tool result received", {
            clientId: client.id,
            requestId: message.requestId,
            callId: message.callId,
            success: message.success,
            outcome,
        });
    });

    messageRouter.register("config", async (client, message) => {
        if (message.type === "config") {
            await handleConfigMessage(client, message, modelsApi);
        }
    });
}

function registerAlertHandlers(): void {
    const owned = (client: AuthenticatedClient, id: string): boolean => {
        if (authService.hasPermission(client.apiKeyId, "admin:*")) return true;
        connectionManager.send(client.id, JSON.stringify({ type: "error", id: crypto.randomUUID(), code: "PERMISSION_DENIED", message: "Only the owner key can act on alerts.", requestId: id }));
        return false;
    };

    messageRouter.register("alert_ack", (client, message) => {
        if (message.type !== "alert_ack" || !owned(client, message.id)) return;
        awareness().onAck(client, message.ids, message.action, message.snoozeMs, message.suggestionId, message.ackToken);
    });

    messageRouter.register("device_push_token", (client, message) => {
        if (message.type !== "device_push_token" || !owned(client, message.id)) return;
        awareness().onPushToken(client, message.token, message.provider);
    });

    messageRouter.register("digest_request", (client, message) => {
        if (message.type !== "digest_request" || !owned(client, message.id)) return;
        awareness().onDigestRequest(client, message.id).catch(err => Log.warn("Digest request failed", { error: err?.message ?? String(err) }));
    });

    messageRouter.register("alert_shown", (client, message) => {
        if (message.type !== "alert_shown" || !owned(client, message.id)) return;
        awareness().onShown(client, message.alertId);
    });

    messageRouter.register("device_presence", (client, message) => {
        if (message.type !== "device_presence") return;
        awareness().onPresence(client, {
            state: message.state,
            focused: message.focused,
            idleMs: message.idleMs,
            dnd: message.dnd,
            screenOn: message.screenOn,
            charging: message.charging,
            battery: message.battery,
        });
    });
}

function sendPendingProactive(client: AuthenticatedClient): void {
    try {
        const pending = pendingFor(client.apiKeyId);
        if (pending.length === 0) return;
        connectionManager.send(client.id, JSON.stringify({ type: "proactive_pending", id: uuid(), messages: pending.map(wireEntry) }));
    } catch (err: any) {
        Log.warn("Could not send pending proactive messages", { error: err.message });
    }
}

export function broadcastAutonomy(level: ReturnType<typeof getAutonomy>, id: string = crypto.randomUUID(), first: "autonomy" | "autoApprove" = "autonomy"): void {
    const frames = [
        { key: "autonomy", value: level },
        { key: "autoApprove", value: level !== "ask" },
    ].sort((a, b) => (a.key === first ? -1 : b.key === first ? 1 : 0));
    for (const f of frames) connectionManager.broadcast(JSON.stringify({ type: "config_response", id, key: f.key, value: f.value }));
}

function parseTelegramPatch(value: unknown): TelegramPatch | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const raw = value as Record<string, unknown>;
    const patch: TelegramPatch = {};
    for (const key of ["enabled", "voiceReplies", "alerts"] as const) {
        if (raw[key] === undefined) continue;
        if (typeof raw[key] !== "boolean") return null;
        patch[key] = raw[key] as boolean;
    }
    if (raw.action !== undefined) {
        if (raw.action !== "pair" && raw.action !== "unpair") return null;
        patch.action = raw.action;
    }
    if (raw.ownerChatId !== undefined) {
        if (typeof raw.ownerChatId !== "string" && typeof raw.ownerChatId !== "number") return null;
        patch.ownerChatId = String(raw.ownerChatId);
    }
    return patch;
}

function sendConfigError(client: AuthenticatedClient, messageId: string, code: string, text: string): void {
    connectionManager.send(client.id, JSON.stringify({
        type: "error",
        id: crypto.randomUUID(),
        code,
        message: text,
        requestId: messageId,
    }));
}

async function handleConfigMessage(client: AuthenticatedClient, message: { id: string; action: string; key: string; value?: unknown }, modelsApi: ModelsApi): Promise<void> {
    if (message.action === "get") {
        if (!authService.hasPermission(client.apiKeyId, "config:read")) {
            Log.warn("Config get rejected: missing config:read permission", { clientId: client.id });
            sendConfigError(client, message.id, "PERMISSION_DENIED", "This API key is not allowed to read config.");
            return;
        }
        let value: unknown;
        switch (message.key) {
            case "model":
                value = modelManager.getActive();
                break;
            case "models":
                value = (await modelsApi.models(message.id, undefined, false)).models;
                break;
            case "sessions":
                value = conversationManager.getStats();
                break;
            case "autoApprove":
                value = isAutoApproveEnabled();
                break;
            case "autonomy":
                value = getAutonomy();
                break;
            case "telegram":
                if (!authService.hasPermission(client.apiKeyId, "admin:*")) {
                    sendConfigError(client, message.id, "PERMISSION_DENIED", "Telegram settings require an admin API key.");
                    return;
                }
                value = telegram().status();
                break;
            case "googleConnectUrl":
                if (!authService.hasPermission(client.apiKeyId, "config:write")) {
                    sendConfigError(client, message.id, "PERMISSION_DENIED", "Connecting a Google account requires config:write.");
                    return;
                }
                value = `/oauth/google/start?token=${issueConnectToken()}`;
                break;
            default:
                sendConfigError(client, message.id, "UNKNOWN_CONFIG", `Unknown config key: ${message.key}`);
                return;
        }
        connectionManager.send(client.id, JSON.stringify({
            type: "config_response",
            id: message.id,
            key: message.key,
            value,
        }));
    } else if (message.action === "set") {
        if (message.key === "autonomy" || (message.key === "autoApprove" && message.value === false)) {
            const requested = message.key === "autonomy" ? parseAutonomy(message.value) : "ask";
            if (!requested) {
                sendConfigError(client, message.id, "INVALID_VALUE", "autonomy must be one of: ask, on, full.");
                return;
            }
            if (requested !== "ask" && !authService.hasPermission(client.apiKeyId, "admin:*")) {
                Log.warn("Autonomy change rejected: admin only", { clientId: client.id, requested });
                sendConfigError(client, message.id, "PERMISSION_DENIED", `Switching autonomy to "${requested}" requires an admin API key.`);
                return;
            }
            const level = setAutonomy(requested, `client ${client.id}`);
            broadcastAutonomy(level, message.id, message.key === "autonomy" ? "autonomy" : "autoApprove");
            return;
        }
        if (!authService.hasPermission(client.apiKeyId, "config:write")) {
            Log.warn("Config set rejected: missing config:write permission", { clientId: client.id, key: message.key });
            sendConfigError(client, message.id, "PERMISSION_DENIED", "This API key is not allowed to change config.");
            return;
        }
        if (message.key === "autoApprove") {
            if (!authService.hasPermission(client.apiKeyId, "admin:*")) {
                Log.warn("autoApprove change rejected: admin only", { clientId: client.id });
                sendConfigError(client, message.id, "PERMISSION_DENIED", "Changing autoApprove requires an admin API key.");
                return;
            }
            if (typeof message.value !== "boolean") {
                sendConfigError(client, message.id, "INVALID_VALUE", "autoApprove must be a boolean.");
                return;
            }
            const level = setAutoApprove(message.value, `client ${client.id}`);
            broadcastAutonomy(level, message.id, "autoApprove");
            return;
        }
        if (message.key === "telegram") {
            if (!authService.hasPermission(client.apiKeyId, "admin:*")) {
                Log.warn("Telegram change rejected: admin only", { clientId: client.id });
                sendConfigError(client, message.id, "PERMISSION_DENIED", "Changing Telegram settings requires an admin API key.");
                return;
            }
            const patch = parseTelegramPatch(message.value);
            if (!patch) {
                sendConfigError(client, message.id, "INVALID_VALUE", "telegram expects an object with enabled, voiceReplies, alerts (booleans) and optionally action: pair or unpair.");
                return;
            }
            try {
                const status = await telegram().update(patch);
                connectionManager.send(client.id, JSON.stringify({ type: "config_response", id: message.id, key: "telegram", value: status }));
            } catch (err: any) {
                sendConfigError(client, message.id, "INVALID_VALUE", err?.message ?? "Could not change the Telegram settings.");
            }
            return;
        }
        if (message.key === "model" && typeof message.value === "string") {
            const result = modelsApi.setRole(message.id, client.apiKeyId, "fast", message.value, true);
            if (!result.ok) {
                sendConfigError(client, message.id, result.code === "PERMISSION_DENIED" ? "PERMISSION_DENIED" : "INVALID_VALUE", result.error ?? "Could not change the model.");
                return;
            }
            connectionManager.send(client.id, JSON.stringify({
                type: "config_response",
                id: message.id,
                key: message.key,
                value: result.roles?.fast ?? message.value,
            }));
            return;
        }
        sendConfigError(client, message.id, "UNKNOWN_CONFIG", `Unknown or read-only config key: ${message.key}`);
    }
}


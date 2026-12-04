import "./loadEnv";
import figlet from "figlet";
import Server from "./server";
import aiOrchestrator from "./ai";
import conversationManager from "./ai/ConversationManager";
import modelManager from "./ai/ModelManager";
import messageRouter from "./server/ws/MessageRouter";
import connectionManager from "./server/ws/ConnectionManager";
import deviceRegistry from "./server/ws/DeviceRegistry";
import streamManager from "./server/ws/StreamManager";
import approvalBroker from "./tools/ApprovalBroker";
import resultBroker from "./tools/ResultBroker";
import authService from "./auth/AuthService";
import llmClient from "./ai/LLMClient";
import { getAIConfig } from "./ai/config";
import cacheManager from "./managers/CacheManager";
import ttsService from "./voice/TtsService";
import { listDueTasks } from "./agent/Scheduler/taskStore";
import { isAutoApproveEnabled, setAutoApprove } from "./agent/runtimeConfig";
import { status as googleStatus, isConfigured as googleConfigured, issueConnectToken } from "./agent/Google/googleAuth";
import { getLocalAddresses } from "./utils/network";
import { closeBrowser } from "./agent/Browser/browserSession";
import type { AuthenticatedClient } from "./types/ws";
import Log from "./Log";
import { v4 as uuid } from "uuid";
import { subagentManager } from "./agent/Subagent/subagentRunner";
import { ModelsApi } from "./server/ws/modelsApi";
import { installCrashHandlers } from "./utils/crashHandlers";

const PORT = parseInt(process.env.PORT || "3000", 10);
const HOST = process.env.HOST || "0.0.0.0";

async function boot(): Promise<void> {
    console.log("");
    try {
        console.log(figlet.textSync("JARVIS", { font: "Standard" }));
    } catch {
        console.log("JARVIS");
    }
    console.log("═".repeat(50));

    Log.info("Booting Jarvis...");

    try {
        await cacheManager.initialize();
        Log.info("Cache initialized");
    } catch (err: any) {
        Log.warn("Cache init failed, continuing without cache", { error: err.message });
    }

    conversationManager.start();

    await ttsService.init();

    messageRouter.setAIHandler((client, message) => aiOrchestrator.handleChat(client, message));

    messageRouter.register("speak", (client, message) => {
        if (message.type !== "speak") return;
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
            }
        })();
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
            // Only the client that started a request may cancel it.
            if (aiOrchestrator.cancelQueued(message.requestId, client.id)) return;
            const stream = streamManager.get(message.requestId);
            if (stream && stream.clientId !== client.id) {
                Log.warn("Cancel rejected: request belongs to another client", { clientId: client.id, requestId: message.requestId });
                return;
            }
            aiOrchestrator.cancelStream(message.requestId);
        }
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

    // Models & providers UI (docs/app-models.md). Replies never contain secrets.
    const modelsApi = new ModelsApi({
        getRegistry: () => llmClient.getRegistry(),
        reload: () => { llmClient.reload(); modelManager.loadFromConfig(); },
        hasPermission: (id, p) => authService.hasPermission(id, p),
    });
    for (const type of ["models_providers", "models_list", "models_roles", "model_select", "models_set_role"]) {
        messageRouter.register(type, async (client, message) => {
            const reply = await modelsApi.handle(message, client.apiKeyId);
            if (reply) connectionManager.send(client.id, JSON.stringify(reply));
        });
    }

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
            // Re-sent approvals (queued by the app across a reconnect) are expected: debug only.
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
        Log.info("Device hello", {
            clientId: client.id,
            deviceId: message.deviceId,
            deviceName: client.metadata.deviceName,
            deviceType: client.metadata.deviceType,
            capabilityCount: (message.capabilities || []).length,
        });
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
        // Re-sent results (queued by the app across a reconnect) are expected: debug only.
        (outcome === "duplicate" ? Log.debug : Log.info).call(Log, "Device tool result received", {
            clientId: client.id,
            requestId: message.requestId,
            callId: message.callId,
            success: message.success,
            outcome,
        });
    });

    messageRouter.register("config", (client, message) => {
        if (message.type === "config") {
            handleConfigMessage(client, message);
        }
    });

    const server = new Server(PORT, HOST);
    await server.start();

    setInterval(() => {
        const cleaned = streamManager.cleanupStale();
        if (cleaned > 0) Log.warn("Swept stale streams", { count: cleaned });
    }, 60_000);

    startProactiveScheduler();
    startGoogleAuthWatchdog();

    const aiConfig = getAIConfig();
    const llmAvailable = await llmClient.isAvailable();
    if (llmAvailable) {
        Log.info("LLM endpoint connection verified", { baseUrl: aiConfig.baseUrl });
        const isOllama = await llmClient.isOllamaNative();

        if (isOllama) {
            await modelManager.syncWithOllama();

            const activeModel = modelManager.getActive();
            Log.info(`Loading ${activeModel} into memory...`, { model: activeModel });
            const chatWarmupMs = await llmClient.warmup(activeModel);
            if (chatWarmupMs > 0) Log.info("Chat model warm", { model: activeModel, loadMs: chatWarmupMs });

            startKeepWarmWatchdog();
        } else {
            Log.info("Non-Ollama OpenAI-compatible endpoint detected; skipping model warm-up and keep-alive management", {
                baseUrl: aiConfig.baseUrl,
            });
        }
        // Additional configured providers (Anthropic, OpenAI, ...): discover their models in the background.
        modelManager.syncAll().catch(() => {});
    } else {
        Log.warn("LLM endpoint not reachable - AI features will not work until it is started", {
            baseUrl: aiConfig.baseUrl,
        });
    }

    Log.info("Jarvis is online", {
        port: PORT,
        host: HOST,
        lan: getLocalAddresses().ipv4,
        llm: llmAvailable ? "connected" : "disconnected",
        baseUrl: aiConfig.baseUrl,
        model: modelManager.getActive(),
    });

    process.on("SIGINT", async () => {
        Log.info("Shutting down Jarvis...");
        conversationManager.stop();
        await closeBrowser();
        await cacheManager.shutdown();
        await server.stop();
        process.exit(0);
    });

    process.on("SIGTERM", async () => {
        Log.info("Shutting down Jarvis...");
        conversationManager.stop();
        await closeBrowser();
        await cacheManager.shutdown();
        await server.stop();
        process.exit(0);
    });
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

function handleConfigMessage(client: AuthenticatedClient, message: { id: string; action: string; key: string; value?: unknown }): void {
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
                value = modelManager.list();
                break;
            case "sessions":
                value = conversationManager.getStats();
                break;
            case "autoApprove":
                value = isAutoApproveEnabled();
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
            setAutoApprove(message.value);
            Log.info("Autonomous mode changed", { autoApprove: message.value, byClient: client.id });
            connectionManager.broadcast(JSON.stringify({
                type: "config_response",
                id: message.id,
                key: message.key,
                value: message.value,
            }));
            return;
        }
        if (message.key === "model" && typeof message.value === "string") {
            modelManager.set(message.value);
            connectionManager.send(client.id, JSON.stringify({
                type: "config_response",
                id: message.id,
                key: message.key,
                value: message.value,
            }));
            return;
        }
        sendConfigError(client, message.id, "UNKNOWN_CONFIG", `Unknown or read-only config key: ${message.key}`);
    }
}

let lastWarmupAttemptAt = 0;

function startKeepWarmWatchdog(): void {
    const CHECK_INTERVAL = 60_000;

    setInterval(async () => {
        const model = modelManager.getActive();
        const loaded = await llmClient.isModelLoaded(model).catch(() => false);
        if (loaded) return;

        const now = Date.now();
        if (now - lastWarmupAttemptAt < 30_000) return;

        lastWarmupAttemptAt = now;
        Log.warn(`Model ${model} no longer loaded, reloading into memory`, { model });
        const ms = await llmClient.warmup(model);
        if (ms > 0) Log.info("Chat model re-warmed", { model, loadMs: ms });
    }, CHECK_INTERVAL);
}

function startProactiveScheduler(): void {
    const CHECK_INTERVAL = 20_000;
    let running = false;

    setInterval(async () => {
        if (running) return;
        const due = listDueTasks();
        if (due.length === 0) return;

        running = true;
        try {
            for (const task of due) {
                Log.info("Running proactive task", { taskId: task.id, instructions: task.instructions });
                await aiOrchestrator.runProactiveTask(task);
            }
        } catch (err: any) {
            Log.error("Proactive scheduler iteration failed", err);
        } finally {
            running = false;
        }
    }, CHECK_INTERVAL);
}

function startGoogleAuthWatchdog(): void {
    const CHECK_INTERVAL = 60 * 60 * 1000;
    const NUDGE_WITHIN_DAYS = 1;
    let lastNudgeAt = 0;

    setInterval(() => {
        if (!googleConfigured()) return;
        const info = googleStatus();
        if (!info.connected || info.expiresInDays === null) return;
        if (info.expiresInDays > NUDGE_WITHIN_DAYS) return;
        if (Date.now() - lastNudgeAt < 20 * 60 * 60 * 1000) return;

        lastNudgeAt = Date.now();
        const streamId = uuid();
        const text = info.expiresInDays <= 0
            ? "Heads up — my connection to your Google account just expired. Tap \"Connect Google\" in the app whenever you get a chance to reconnect it."
            : `Heads up — my connection to your Google account expires in about ${info.expiresInDays} day${info.expiresInDays === 1 ? "" : "s"}. Tap "Connect Google" in the app to reconnect it before then.`;
        connectionManager.broadcast(JSON.stringify({ type: "token", id: uuid(), content: text, requestId: streamId, kind: "assistant", proactive: true }));
        connectionManager.broadcast(JSON.stringify({ type: "stream_end", id: uuid(), requestId: streamId, fullResponse: text, model: "system", proactive: true }));
        Log.info("Google auth expiry nudge sent", { expiresInDays: info.expiresInDays });
    }, CHECK_INTERVAL);
}

// Uncaught exceptions are logged and exit non-zero (ProcessManager restarts us);
// unhandled rejections are only logged.
installCrashHandlers();

boot().catch((err) => {
    Log.error("Fatal boot error", err);
    process.exit(1);
});

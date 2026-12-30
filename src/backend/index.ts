import "./loadEnv";
import figlet from "figlet";
import Server from "./server";
import aiOrchestrator from "./ai";
import conversationManager from "./ai/ConversationManager";
import modelManager from "./ai/ModelManager";
import connectionManager from "./server/ws/ConnectionManager";
import streamManager from "./server/ws/StreamManager";
import llmClient from "./ai/LLMClient";
import { getAIConfig } from "./ai/config";
import cacheManager from "./managers/CacheManager";
import ttsService from "./voice/TtsService";
import { listDueTasks, proactiveConcurrency } from "./agent/Scheduler/taskStore";
import { ProactiveScheduler } from "./agent/Scheduler/scheduler";
import { status as googleStatus, isConfigured as googleConfigured } from "./agent/Google/googleAuth";
import { getLocalAddresses } from "./utils/network";
import { closeBrowser, warnAboutBrowserSandbox } from "./agent/Browser/browserSession";
import Log from "./Log";
import { v4 as uuid } from "uuid";
import { installCrashHandlers } from "./utils/crashHandlers";
import { registerMessageHandlers } from "./server/ws/registerHandlers";
import { memoryReembedder, warnIfNoEmbeddingRole } from "./agent/Memory/reembed";
import { startAttachmentRetention } from "./attachments/retention";
import { startHousekeeping } from "./utils/housekeeping";
import localMcp from "./mcp/manager";
import { watchAutonomy } from "./agent/autonomy";
import { watchControl } from "./server/ws/controlHandlers";
import { broadcastAutonomy } from "./server/ws/registerHandlers";
import { loadConfig } from "./config/jarvisConfig";
import { awareness } from "./awareness/engine";
import { telegram } from "./telegram/service";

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

    registerMessageHandlers();

    try {
        localMcp.configure(loadConfig().config.mcpServers);
        void localMcp.start();
    } catch (err: any) {
        Log.warn("Local MCP servers were not started", { error: err.message });
    }

    const server = new Server(PORT, HOST);
    await server.start();

    setInterval(() => {
        const cleaned = streamManager.cleanupStale();
        if (cleaned > 0) Log.warn("Swept stale streams", { count: cleaned });
    }, 60_000);

    watchAutonomy(level => broadcastAutonomy(level));
    watchControl();
    startProactiveScheduler();
    awareness().start();
    void telegram().start().catch(err => Log.warn("Telegram channel did not start", { error: err?.message ?? String(err) }));
    startAttachmentRetention();
    startHousekeeping();
    startGoogleAuthWatchdog();

    warnAboutBrowserSandbox();
    if (!warnIfNoEmbeddingRole()) void memoryReembedder.trigger("startup");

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
        awareness().stop();
        await telegram().stop();
        await closeBrowser();
        await localMcp.close();
        await cacheManager.shutdown();
        await server.stop();
        process.exit(0);
    });

    process.on("SIGTERM", async () => {
        Log.info("Shutting down Jarvis...");
        conversationManager.stop();
        awareness().stop();
        await telegram().stop();
        await closeBrowser();
        await localMcp.close();
        await cacheManager.shutdown();
        await server.stop();
        process.exit(0);
    });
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
    const scheduler = new ProactiveScheduler({
        listDue: listDueTasks,
        run: task => aiOrchestrator.runProactiveTask(task),
        concurrency: proactiveConcurrency,
    });
    scheduler.start(20_000);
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

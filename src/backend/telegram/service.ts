import Log from "../Log";
import authService from "../auth/AuthService";
import aiOrchestrator from "../ai";
import { awareness } from "../awareness/engine";
import connectionManager from "../server/ws/ConnectionManager";
import approvalBroker from "../tools/ApprovalBroker";
import voiceRegistry from "../voice/registry";
import { voiceLimits } from "../voice/limits";
import { normalizeLanguage } from "../voice/language";
import ttsService from "../voice/TtsService";
import { TelegramApi, TelegramApiError, type TelegramClient } from "./api";
import { STT_SAMPLE_RATE, toPcm16k, wavToOggOpus } from "./audio";
import { TelegramChannel, VoiceUnavailableError } from "./channel";
import { botToken, kvStore, normalizeChatId, type TelegramStore } from "./settings";

const POLL_TIMEOUT_SEC = 30;
const BACKOFF_START_MS = 1000;
const BACKOFF_MAX_MS = 30_000;

export interface TelegramStatus {
    tokenSet: boolean;
    enabled: boolean;
    running: boolean;
    paired: boolean;
    ownerChatId: string | null;
    ownerFromEnv: boolean;
    botUsername: string | null;
    pairingCode: string | null;
    pairingExpiresAt: number | null;
    voiceReplies: boolean;
    alerts: boolean;
    voiceReady: boolean;
    lastError: string | null;
}

export interface TelegramPatch {
    enabled?: boolean;
    voiceReplies?: boolean;
    alerts?: boolean;
    ownerChatId?: string;
    action?: "pair" | "unpair";
}

export interface ServiceOptions {
    store?: TelegramStore;
    api?: TelegramClient;
    channel?: TelegramChannel;
    env?: NodeJS.ProcessEnv;
}

async function transcribe(pcm: Buffer): Promise<string> {
    const limits = voiceLimits();
    const seconds = pcm.length / 2 / STT_SAMPLE_RATE;
    if (seconds > limits.maxUtteranceSeconds) {
        throw new VoiceUnavailableError(`That voice note is longer than the ${limits.maxUtteranceSeconds} second limit.`);
    }
    const resolved = await voiceRegistry.resolveStt();
    if (!("engine" in resolved)) throw new VoiceUnavailableError("Voice notes aren't available: speech recognition is not set up on the server.");
    const engine = resolved.engine;
    if (!engine.encodings.includes("pcm_s16le")) throw new VoiceUnavailableError("Voice notes aren't available with the current speech engine.");
    const stream = engine.open({
        sampleRate: STT_SAMPLE_RATE,
        encoding: "pcm_s16le",
        language: normalizeLanguage(process.env.STT_LANGUAGE),
        signal: AbortSignal.timeout(120_000),
        onPartial: () => {},
        onError: error => Log.warn("Telegram speech recognition failed", { error: error.message }),
    });
    stream.push(pcm);
    return stream.finish();
}

export class TelegramService {
    private api: TelegramClient | null = null;
    private abort: AbortController | null = null;
    private loop: Promise<void> | null = null;
    private botUsername: string | null = null;
    private lastError: string | null = null;
    private readonly store: TelegramStore;
    private readonly env: NodeJS.ProcessEnv;
    readonly channel: TelegramChannel;

    constructor(private readonly options: ServiceOptions = {}) {
        this.store = options.store ?? kvStore();
        this.env = options.env ?? process.env;
        this.channel = options.channel ?? new TelegramChannel({
            api: this.proxyApi(),
            store: this.store,
            env: this.env,
            ownerKeyId: () => authService.defaultOwnerId(),
            register: client => connectionManager.register(client),
            unregister: id => connectionManager.unregister(id),
            chat: (client, message) => aiOrchestrator.handleChat(client, message),
            cancel: (requestId, clientId) => {
                if (!aiOrchestrator.cancelQueued(requestId, clientId)) aiOrchestrator.cancelStream(requestId);
            },
            approve: (requestId, callId, action, clientId, apiKeyId) =>
                approvalBroker.resolve(requestId, callId, action, clientId, apiKeyId, undefined),
            toPcm: audio => toPcm16k(audio).catch(err => {
                throw new VoiceUnavailableError(/ENOENT/.test(String(err?.message)) ? "Voice notes need ffmpeg on the server." : "I couldn't decode that voice note.");
            }),
            transcribe,
            speak: async text => {
                const wav = await ttsService.synthesize(text);
                return wav ? wavToOggOpus(wav.audio) : null;
            },
            acknowledge: (alertId, action) => {
                awareness().manager.acknowledge([alertId], action, { via: "telegram" });
            },
        });
    }

    private proxyApi(): TelegramClient {
        const get = (): TelegramClient => {
            if (!this.api) throw new Error("Telegram is not running");
            return this.api;
        };
        return {
            getMe: () => get().getMe(),
            deleteWebhook: () => get().deleteWebhook(),
            getUpdates: (o, t, s) => get().getUpdates(o, t, s),
            sendMessage: (c, t, k) => get().sendMessage(c, t, k),
            editMessageText: (c, m, t, k) => get().editMessageText(c, m, t, k),
            answerCallbackQuery: (i, t) => get().answerCallbackQuery(i, t),
            sendChatAction: (c, a) => get().sendChatAction(c, a),
            downloadFile: f => get().downloadFile(f),
            sendVoice: (c, a) => get().sendVoice(c, a),
        };
    }

    running(): boolean {
        return this.loop !== null;
    }

    async start(): Promise<void> {
        if (this.loop) return;
        const settings = this.channel.settings();
        if (!settings.enabled) {
            Log.info("Telegram channel disabled", { tokenSet: settings.tokenSet });
            return;
        }
        this.api = this.options.api ?? new TelegramApi(botToken(this.env));
        this.channel.setActive(true);
        this.abort = new AbortController();
        const signal = this.abort.signal;
        this.loop = this.run(signal).finally(() => {
            this.loop = null;
        });
        awareness().router.addChannel({
            name: "telegram",
            ready: () => this.channel.alertsReady(),
            send: alert => this.channel.sendAlert(alert),
            sendText: text => this.channel.sendText(text),
        });
    }

    async stop(): Promise<void> {
        const loop = this.loop;
        this.abort?.abort();
        this.channel.setActive(false);
        awareness().router.removeChannel("telegram");
        await loop?.catch(() => {});
        this.abort = null;
        this.api = null;
    }

    async reload(): Promise<void> {
        const wanted = this.channel.settings().enabled;
        if (wanted && !this.running()) await this.start();
        else if (!wanted && this.running()) await this.stop();
    }

    private async run(signal: AbortSignal): Promise<void> {
        const api = this.api!;
        try {
            const me = await api.getMe();
            this.botUsername = me.username ?? null;
            await api.deleteWebhook();
            this.lastError = null;
            Log.info("Telegram channel started", { bot: this.botUsername });
        } catch (err: any) {
            this.lastError = err?.message ?? String(err);
            Log.error("Telegram could not start; check TELEGRAM_BOT_TOKEN", err);
            this.channel.setActive(false);
            return;
        }
        this.channel.ensurePairingCode();
        let offset = 0;
        let backoff = BACKOFF_START_MS;
        while (!signal.aborted) {
            try {
                const updates = await api.getUpdates(offset, POLL_TIMEOUT_SEC, signal);
                backoff = BACKOFF_START_MS;
                this.lastError = null;
                for (const update of updates) {
                    offset = Math.max(offset, update.update_id + 1);
                    void this.channel.dispatch(update);
                }
            } catch (err: any) {
                if (signal.aborted) break;
                this.lastError = err?.message ?? String(err);
                const wait = err instanceof TelegramApiError && err.retryAfter ? err.retryAfter * 1000 : backoff;
                Log.warn("Telegram polling failed", { error: this.lastError, retryInMs: wait });
                backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
                await new Promise<void>(resolve => {
                    const timer = setTimeout(resolve, wait);
                    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
                });
            }
        }
    }

    status(): TelegramStatus {
        const settings = this.channel.settings();
        const stored = this.store.read();
        const codeLive = !settings.paired && stored.pairingCode && (stored.pairingExpiresAt ?? 0) > Date.now();
        return {
            tokenSet: settings.tokenSet,
            enabled: settings.enabled,
            running: this.running() && this.channel.isActive(),
            paired: settings.paired,
            ownerChatId: settings.ownerChatId,
            ownerFromEnv: settings.ownerFromEnv,
            botUsername: this.botUsername,
            pairingCode: codeLive ? stored.pairingCode ?? null : null,
            pairingExpiresAt: codeLive ? stored.pairingExpiresAt ?? null : null,
            voiceReplies: settings.voiceReplies,
            alerts: settings.alerts,
            voiceReady: ttsService.ready,
            lastError: this.lastError,
        };
    }

    async update(patch: TelegramPatch): Promise<TelegramStatus> {
        const next: Record<string, unknown> = {};
        if (typeof patch.enabled === "boolean") next.enabled = patch.enabled;
        if (typeof patch.voiceReplies === "boolean") next.voiceReplies = patch.voiceReplies;
        if (typeof patch.alerts === "boolean") next.alerts = patch.alerts;
        if (patch.ownerChatId !== undefined) {
            const id = normalizeChatId(patch.ownerChatId);
            if (id === null) throw new Error("ownerChatId must be a numeric Telegram chat id.");
            next.ownerChatId = id;
        }
        if (Object.keys(next).length > 0) this.store.write(next);
        if (patch.action === "unpair") this.channel.unpair();
        await this.reload();
        if (patch.action === "pair" || patch.action === "unpair") this.channel.ensurePairingCode(patch.action === "pair");
        return this.status();
    }
}

let shared: TelegramService | null = null;

export function telegram(): TelegramService {
    if (!shared) shared = new TelegramService();
    return shared;
}

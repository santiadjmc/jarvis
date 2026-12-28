import { randomBytes, randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import Log from "../Log";
import type { AlertRow } from "../awareness/types";
import type { AuthenticatedClient } from "../types/ws";
import type { ApprovalDelivery } from "../tools/ApprovalBroker";
import type { InlineKeyboard, TelegramCallback, TelegramClient, TelegramMessage, TelegramUpdate } from "./api";
import { splitForTelegram } from "./audio";
import {
    MAX_PAIRING_ATTEMPTS,
    PAIRING_TTL_MS,
    codesMatch,
    formatCode,
    generateCode,
    resolveSettings,
    type TelegramSettings,
    type TelegramStore,
} from "./settings";

export class VoiceUnavailableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "VoiceUnavailableError";
    }
}

export interface ChannelDeps {
    api: TelegramClient;
    store: TelegramStore;
    env?: NodeJS.ProcessEnv;
    ownerKeyId(): string;
    register(client: AuthenticatedClient): void;
    unregister(clientId: string): void;
    chat(client: AuthenticatedClient, message: Record<string, unknown>): Promise<void>;
    cancel(requestId: string, clientId: string): void;
    approve(requestId: string, callId: string, action: "approve" | "deny", clientId: string, apiKeyId: string): ApprovalDelivery;
    toPcm(audio: Buffer): Promise<Buffer>;
    transcribe(pcm: Buffer): Promise<string>;
    speak(text: string): Promise<Buffer | null>;
    acknowledge(alertId: string, action: "ack" | "snooze"): void;
    now?: () => number;
}

interface Turn {
    requestId: string;
    chatId: string;
    client: AuthenticatedClient;
    tasks: Promise<void>[];
    reply: string | null;
    error: string | null;
    cancelled: boolean;
}

type PendingAction =
    | { kind: "approval"; requestId: string; callId: string; clientId: string; apiKeyId: string; tool: string; messageId?: number };

const PARAMS_PREVIEW_CHARS = 700;
const TYPING_INTERVAL_MS = 4000;
const MAX_VOICE_SECONDS = 600;
const MAX_PENDING = 200;
const SNOOZE_LABEL = "15m";
const MAX_ANSWERED = 500;

export function preview(params: unknown): string {
    let text: string;
    try {
        text = JSON.stringify(params, null, 2) ?? "";
    } catch {
        text = String(params);
    }
    return text.length > PARAMS_PREVIEW_CHARS ? `${text.slice(0, PARAMS_PREVIEW_CHARS)}...` : text;
}

export class TelegramChannel {
    private readonly pending = new Map<string, PendingAction>();
    private readonly answered = new Set<string>();
    private readonly turns = new Map<string, Turn>();
    private readonly inflight = new Set<Promise<void>>();
    private active = false;

    constructor(private readonly deps: ChannelDeps) {}

    private now(): number {
        return (this.deps.now ?? Date.now)();
    }

    settings(): TelegramSettings {
        return resolveSettings(this.deps.env ?? process.env, this.deps.store.read());
    }

    setActive(value: boolean): void {
        this.active = value;
    }

    isActive(): boolean {
        return this.active;
    }

    dispatch(update: TelegramUpdate): Promise<void> {
        const work = this.handle(update).catch(err => {
            Log.warn("Telegram update failed", { error: err?.message ?? String(err) });
        });
        this.inflight.add(work);
        void work.finally(() => this.inflight.delete(work));
        return work;
    }

    async idle(): Promise<void> {
        while (this.inflight.size > 0) await Promise.all([...this.inflight]);
    }

    async handle(update: TelegramUpdate): Promise<void> {
        if (update.callback_query) {
            await this.onCallback(update.callback_query);
            return;
        }
        if (update.message) await this.onMessage(update.message);
    }

    ensurePairingCode(force = false): { code: string; expiresAt: number } | null {
        if (this.settings().paired) return null;
        const stored = this.deps.store.read();
        const now = this.now();
        if (!force && stored.pairingCode && stored.pairingExpiresAt && stored.pairingExpiresAt > now) {
            return { code: stored.pairingCode, expiresAt: stored.pairingExpiresAt };
        }
        const code = generateCode();
        const expiresAt = now + PAIRING_TTL_MS;
        this.deps.store.write({ pairingCode: code, pairingExpiresAt: expiresAt, pairingAttempts: 0 });
        Log.info("Telegram pairing code ready", { code: formatCode(code), expiresInMinutes: Math.round(PAIRING_TTL_MS / 60000), howTo: "send /start <code> to the bot" });
        return { code, expiresAt };
    }

    unpair(): void {
        this.deps.store.write({ ownerChatId: undefined, pairingCode: undefined, pairingExpiresAt: undefined, pairingAttempts: 0 });
        Log.warn("Telegram owner chat unpaired");
    }

    private isOwner(chatId: string): boolean {
        const owner = this.settings().ownerChatId;
        return owner !== null && owner === chatId;
    }

    private ignore(kind: string, chatId: string, userId: number | undefined): void {
        Log.warn("Telegram update ignored: not from the owner chat", { kind, chatId, userId });
    }

    private async onMessage(msg: TelegramMessage): Promise<void> {
        const chatId = String(msg.chat.id);
        const settings = this.settings();
        if (!settings.paired) {
            await this.tryPair(msg, chatId);
            return;
        }
        if (!this.isOwner(chatId)) {
            this.ignore("message", chatId, msg.from?.id);
            return;
        }
        if (msg.chat.type === "private" && msg.from && String(msg.from.id) !== chatId) {
            this.ignore("message", chatId, msg.from.id);
            return;
        }
        const voice = msg.voice ?? msg.audio;
        if (voice) {
            await this.onVoice(chatId, voice.file_id, voice.duration);
            return;
        }
        const text = msg.text?.trim();
        if (!text) return;
        if (/^\/start(@\w+)?(\s|$)/i.test(text)) {
            await this.say(chatId, "Already paired. Send me a message or a voice note.");
            return;
        }
        if (/^\/cancel(@\w+)?$/i.test(text)) {
            await this.cancelTurns(chatId);
            return;
        }
        await this.runTurn(chatId, text, false);
    }

    private async tryPair(msg: TelegramMessage, chatId: string): Promise<void> {
        const text = msg.text?.trim() ?? "";
        const match = /^\/start(?:@\w+)?\s+(\S+)$/i.exec(text);
        if (!match || msg.chat.type !== "private" || !msg.from || String(msg.from.id) !== chatId || !this.active) {
            this.ignore("message", chatId, msg.from?.id);
            return;
        }
        const stored = this.deps.store.read();
        const now = this.now();
        if (!stored.pairingCode || !stored.pairingExpiresAt || stored.pairingExpiresAt <= now) {
            Log.warn("Telegram pairing attempt rejected: no active code", { chatId });
            return;
        }
        if (!codesMatch(stored.pairingCode, match[1])) {
            const attempts = (stored.pairingAttempts ?? 0) + 1;
            Log.warn("Telegram pairing attempt rejected: wrong code", { chatId, attempts });
            if (attempts >= MAX_PAIRING_ATTEMPTS) {
                this.deps.store.write({ pairingCode: undefined, pairingExpiresAt: undefined, pairingAttempts: 0 });
                this.ensurePairingCode(true);
            } else {
                this.deps.store.write({ pairingAttempts: attempts });
            }
            return;
        }
        this.deps.store.write({ ownerChatId: chatId, pairingCode: undefined, pairingExpiresAt: undefined, pairingAttempts: 0 });
        Log.info("Telegram owner chat paired", { chatId });
        await this.say(chatId, "Paired. This chat is now your private line to Jarvis. Send a message or a voice note any time.");
    }

    private async onVoice(chatId: string, fileId: string, duration: number | undefined): Promise<void> {
        if (duration !== undefined && duration > MAX_VOICE_SECONDS) {
            await this.say(chatId, `That voice note is too long. Keep it under ${Math.round(MAX_VOICE_SECONDS / 60)} minutes.`);
            return;
        }
        let transcript: string;
        try {
            const raw = await this.deps.api.downloadFile(fileId);
            const pcm = await this.deps.toPcm(raw);
            transcript = (await this.deps.transcribe(pcm)).trim();
        } catch (err: any) {
            Log.warn("Telegram voice note failed", { error: err?.message ?? String(err) });
            await this.say(chatId, err instanceof VoiceUnavailableError ? err.message : "I couldn't process that voice note.");
            return;
        }
        if (!transcript) {
            await this.say(chatId, "I couldn't make out anything in that voice note.");
            return;
        }
        await this.say(chatId, `Heard: ${transcript}`);
        await this.runTurn(chatId, transcript, true);
    }

    private makeClient(requestId: string): AuthenticatedClient {
        const ws = {
            readyState: 1,
            send: (data: unknown) => this.onFrame(requestId, data),
            ping: () => {},
            terminate: () => {},
            close: () => {},
        } as unknown as WebSocket;
        const at = this.now();
        return {
            id: `telegram:${requestId}`,
            ws,
            apiKeyId: this.deps.ownerKeyId(),
            role: "admin",
            connectedAt: at,
            lastActivityAt: at,
            isAlive: true,
            metadata: { deviceId: "telegram", deviceName: "Telegram", deviceType: "telegram", channel: "telegram", capabilities: [], features: [] },
        };
    }

    private onFrame(requestId: string, data: unknown): void {
        const turn = this.turns.get(requestId);
        if (!turn || typeof data !== "string") return;
        let frame: Record<string, any>;
        try {
            frame = JSON.parse(data);
        } catch {
            return;
        }
        if (frame.requestId !== requestId) return;
        if (frame.type === "stream_end" && !frame.proactive) {
            turn.reply = typeof frame.fullResponse === "string" ? frame.fullResponse : "";
        } else if (frame.type === "error") {
            turn.error = typeof frame.message === "string" ? frame.message : "The request failed.";
        } else if (frame.type === "tool_call" && frame.approvalRequired === true) {
            turn.tasks.push(this.askApproval(turn, String(frame.callId), String(frame.tool), frame.params));
        }
    }

    private token(): string {
        return randomBytes(6).toString("hex");
    }

    private remember(token: string, action: PendingAction): void {
        this.pending.set(token, action);
        while (this.pending.size > MAX_PENDING) {
            const oldest = this.pending.keys().next().value;
            if (oldest === undefined) break;
            this.pending.delete(oldest);
        }
    }

    private async askApproval(turn: Turn, callId: string, tool: string, params: unknown): Promise<void> {
        const token = this.token();
        const action: PendingAction = { kind: "approval", requestId: turn.requestId, callId, clientId: turn.client.id, apiKeyId: turn.client.apiKeyId, tool };
        this.remember(token, action);
        const keyboard: InlineKeyboard = {
            inline_keyboard: [[
                { text: "Approve", callback_data: `ap:${token}:a` },
                { text: "Deny", callback_data: `ap:${token}:d` },
            ]],
        };
        try {
            const sent = await this.deps.api.sendMessage(turn.chatId, `Approval needed: ${tool}\n\n${preview(params)}`, keyboard);
            action.messageId = sent.message_id;
        } catch (err: any) {
            Log.warn("Telegram approval prompt failed", { error: err?.message ?? String(err) });
        }
    }

    private async onCallback(cb: TelegramCallback): Promise<void> {
        const chat = cb.message?.chat;
        const chatId = chat ? String(chat.id) : "";
        const fromOwner = chat !== undefined && this.isOwner(chatId) && (chat.type !== "private" || String(cb.from.id) === chatId);
        if (!fromOwner) {
            this.ignore("callback", chatId, cb.from.id);
            return;
        }
        const match = /^(ap|al):([0-9a-f-]+):(a|d|ack|snooze)$/.exec(cb.data ?? "");
        if (match && match[1] === "al" && (match[3] === "ack" || match[3] === "snooze")) {
            await this.onAlertCallback(cb, match[2], match[3], chatId);
            return;
        }
        const action = match ? this.pending.get(match[2]) : undefined;
        if (!match || !action) {
            await this.deps.api.answerCallbackQuery(cb.id, "This request is no longer active.").catch(() => {});
            return;
        }
        const messageId = cb.message?.message_id ?? action.messageId;
        if (match[1] === "ap" && (match[3] === "a" || match[3] === "d")) {
            const decision = match[3] === "a" ? "approve" : "deny";
            const outcome = this.deps.approve(action.requestId, action.callId, decision, action.clientId, action.apiKeyId);
            this.pending.delete(match[2]);
            const label = outcome === "accepted" ? (decision === "approve" ? "Approved" : "Denied") : "Already handled or expired";
            await this.deps.api.answerCallbackQuery(cb.id, label).catch(() => {});
            if (messageId !== undefined) await this.deps.api.editMessageText(chatId, messageId, `${label}: ${action.tool}`).catch(() => {});
            return;
        }
        await this.deps.api.answerCallbackQuery(cb.id).catch(() => {});
    }

    private async onAlertCallback(cb: TelegramCallback, alertId: string, action: "ack" | "snooze", chatId: string): Promise<void> {
        const messageId = cb.message?.message_id;
        if (this.answered.has(alertId)) {
            await this.deps.api.answerCallbackQuery(cb.id, "Already handled.").catch(() => {});
            return;
        }
        this.answered.add(alertId);
        while (this.answered.size > MAX_ANSWERED) {
            const oldest = this.answered.values().next().value;
            if (oldest === undefined) break;
            this.answered.delete(oldest);
        }
        this.deps.acknowledge(alertId, action);
        const label = action === "ack" ? "Acknowledged" : `Snoozed for ${SNOOZE_LABEL}`;
        await this.deps.api.answerCallbackQuery(cb.id, label).catch(() => {});
        const title = (cb.message?.text ?? "").split("\n")[0].trim();
        if (messageId !== undefined) await this.deps.api.editMessageText(chatId, messageId, `${title ? `${title}\n\n` : ""}${label}`).catch(() => {});
    }

    private startTyping(chatId: string): () => void {
        const tick = () => void this.deps.api.sendChatAction(chatId, "typing").catch(() => {});
        tick();
        const timer = setInterval(tick, TYPING_INTERVAL_MS);
        timer.unref();
        return () => clearInterval(timer);
    }

    private async runTurn(chatId: string, text: string, voiceIn: boolean): Promise<void> {
        const requestId = randomUUID();
        const client = this.makeClient(requestId);
        const turn: Turn = { requestId, chatId, client, tasks: [], reply: null, error: null, cancelled: false };
        this.turns.set(requestId, turn);
        this.deps.register(client);
        const stopTyping = this.startTyping(chatId);
        try {
            await this.deps.chat(client, { type: "chat", id: requestId, content: text });
            while (turn.tasks.length > 0) await Promise.all(turn.tasks.splice(0));
        } catch (err: any) {
            Log.warn("Telegram chat turn failed", { error: err?.message ?? String(err) });
            turn.error = "The request failed.";
        } finally {
            stopTyping();
            this.deps.unregister(client.id);
            this.turns.delete(requestId);
        }
        await this.closePending(chatId, requestId);
        if (turn.cancelled) return;
        if (turn.reply !== null && turn.reply.trim() !== "") {
            await this.say(chatId, turn.reply);
            if (voiceIn && this.settings().voiceReplies) await this.sendVoiceReply(chatId, turn.reply);
        } else if (turn.error) {
            await this.say(chatId, `Something went wrong: ${turn.error}`);
        }
    }

    private async closePending(chatId: string, requestId: string): Promise<void> {
        for (const [token, action] of [...this.pending]) {
            if (action.kind !== "approval" || action.requestId !== requestId) continue;
            this.pending.delete(token);
            if (action.messageId !== undefined) {
                await this.deps.api.editMessageText(chatId, action.messageId, `No longer waiting: ${action.tool}`).catch(() => {});
            }
        }
    }

    private async sendVoiceReply(chatId: string, text: string): Promise<void> {
        try {
            const ogg = await this.deps.speak(text);
            if (ogg) await this.deps.api.sendVoice(chatId, ogg);
        } catch (err: any) {
            Log.warn("Telegram voice reply failed", { error: err?.message ?? String(err) });
        }
    }

    private async cancelTurns(chatId: string): Promise<void> {
        const mine = [...this.turns.values()].filter(t => t.chatId === chatId);
        if (mine.length === 0) {
            await this.say(chatId, "Nothing is running.");
            return;
        }
        for (const turn of mine) {
            turn.cancelled = true;
            this.deps.cancel(turn.requestId, turn.client.id);
        }
        await this.say(chatId, "Cancelled.");
    }

    private async say(chatId: string, text: string): Promise<void> {
        for (const part of splitForTelegram(text)) {
            try {
                await this.deps.api.sendMessage(chatId, part);
            } catch (err: any) {
                Log.warn("Telegram send failed", { error: err?.message ?? String(err) });
                return;
            }
        }
    }

    alertsReady(): boolean {
        const s = this.settings();
        return this.active && s.enabled && s.alerts && s.ownerChatId !== null;
    }

    async sendAlert(alert: AlertRow): Promise<boolean> {
        const owner = this.settings().ownerChatId;
        if (!this.alertsReady() || owner === null) return false;
        this.answered.delete(alert.id);
        const keyboard: InlineKeyboard = {
            inline_keyboard: [[
                { text: "ACK", callback_data: `al:${alert.id}:ack` },
                { text: `SNOOZE ${SNOOZE_LABEL}`, callback_data: `al:${alert.id}:snooze` },
            ]],
        };
        try {
            await this.deps.api.sendMessage(owner, `${alert.title}\n\n${alert.body}`.trim(), keyboard);
            return true;
        } catch (err: any) {
            Log.warn("Telegram alert delivery failed", { alert: alert.id, error: err?.message ?? String(err) });
            return false;
        }
    }

    async sendText(text: string): Promise<boolean> {
        const owner = this.settings().ownerChatId;
        if (!this.alertsReady() || owner === null) return false;
        await this.say(owner, text);
        return true;
    }
}

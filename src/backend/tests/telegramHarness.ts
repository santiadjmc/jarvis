import type { InlineKeyboard, TelegramClient, TelegramUpdate, TelegramUser } from "../telegram/api";

export interface SentMessage {
    id: number;
    chatId: string;
    text: string;
    keyboard?: InlineKeyboard;
}

export class FakeTelegram implements TelegramClient {
    sent: SentMessage[] = [];
    edits: Array<{ chatId: string; messageId: number; text: string }> = [];
    answers: Array<{ id: string; text?: string }> = [];
    actions: string[] = [];
    voices: Array<{ chatId: string; size: number }> = [];
    files = new Map<string, Buffer>();
    failSend = false;
    private nextId = 100;
    private queue: TelegramUpdate[] = [];
    private waiters: Array<() => void> = [];
    private updateId = 1;

    async getMe(): Promise<TelegramUser> {
        return { id: 1, is_bot: true, username: "jarvis_test_bot" };
    }

    async deleteWebhook(): Promise<void> {}

    async getUpdates(offset: number, _timeout: number, signal?: AbortSignal): Promise<TelegramUpdate[]> {
        for (;;) {
            const ready = this.queue.filter(u => u.update_id >= offset);
            if (ready.length > 0) {
                this.queue = this.queue.filter(u => u.update_id >= offset);
                return ready;
            }
            await new Promise<void>((resolve, reject) => {
                const wake = () => resolve();
                this.waiters.push(wake);
                signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
        }
    }

    push(update: Omit<TelegramUpdate, "update_id">): TelegramUpdate {
        const full = { ...update, update_id: this.updateId++ } as TelegramUpdate;
        this.queue.push(full);
        for (const wake of this.waiters.splice(0)) wake();
        return full;
    }

    async sendMessage(chatId: string, text: string, keyboard?: InlineKeyboard) {
        if (this.failSend) throw new Error("send failed");
        const id = this.nextId++;
        this.sent.push({ id, chatId, text, keyboard });
        return { message_id: id, chat: { id: Number(chatId), type: "private" } };
    }

    async editMessageText(chatId: string, messageId: number, text: string): Promise<void> {
        this.edits.push({ chatId, messageId, text });
    }

    async answerCallbackQuery(id: string, text?: string): Promise<void> {
        this.answers.push({ id, text });
    }

    async sendChatAction(_chatId: string, action: string): Promise<void> {
        this.actions.push(action);
    }

    async downloadFile(fileId: string): Promise<Buffer> {
        const file = this.files.get(fileId);
        if (!file) throw new Error("no such file");
        return file;
    }

    async sendVoice(chatId: string, audio: Buffer): Promise<void> {
        this.voices.push({ chatId, size: audio.length });
    }

    texts(chatId?: string): string[] {
        return this.sent.filter(m => !chatId || m.chatId === chatId).map(m => m.text);
    }
}

export function textUpdate(chatId: number | string, text: string, over: { fromId?: number; type?: string } = {}) {
    const id = Number(chatId);
    return {
        message: {
            message_id: Math.floor(Math.random() * 1e6),
            from: { id: over.fromId ?? id },
            chat: { id, type: over.type ?? "private" },
            text,
        },
    };
}

export function voiceUpdate(chatId: number | string, fileId: string, duration = 3) {
    const id = Number(chatId);
    return {
        message: {
            message_id: Math.floor(Math.random() * 1e6),
            from: { id },
            chat: { id, type: "private" },
            voice: { file_id: fileId, duration },
        },
    };
}

export function callbackUpdate(chatId: number | string, data: string, over: { fromId?: number; messageId?: number } = {}) {
    const id = Number(chatId);
    return {
        callback_query: {
            id: `cb-${Math.random().toString(36).slice(2)}`,
            from: { id: over.fromId ?? id },
            data,
            message: { message_id: over.messageId ?? 100, chat: { id, type: "private" } },
        },
    };
}

export async function until(check: () => boolean, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (!check()) {
        if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface TelegramUser {
    id: number;
    is_bot?: boolean;
    username?: string;
    first_name?: string;
}

export interface TelegramChat {
    id: number;
    type: string;
}

export interface TelegramVoice {
    file_id: string;
    duration?: number;
    file_size?: number;
    mime_type?: string;
}

export interface TelegramMessage {
    message_id: number;
    from?: TelegramUser;
    chat: TelegramChat;
    text?: string;
    voice?: TelegramVoice;
    audio?: TelegramVoice;
}

export interface TelegramCallback {
    id: string;
    from: TelegramUser;
    data?: string;
    message?: TelegramMessage;
}

export interface TelegramUpdate {
    update_id: number;
    message?: TelegramMessage;
    callback_query?: TelegramCallback;
}

export interface InlineButton {
    text: string;
    callback_data: string;
}

export interface InlineKeyboard {
    inline_keyboard: InlineButton[][];
}

export class TelegramApiError extends Error {
    constructor(message: string, readonly code: number, readonly retryAfter?: number) {
        super(message);
        this.name = "TelegramApiError";
    }
}

export interface TelegramClient {
    getMe(): Promise<TelegramUser>;
    deleteWebhook(): Promise<void>;
    getUpdates(offset: number, timeoutSec: number, signal?: AbortSignal): Promise<TelegramUpdate[]>;
    sendMessage(chatId: string, text: string, keyboard?: InlineKeyboard): Promise<TelegramMessage>;
    editMessageText(chatId: string, messageId: number, text: string, keyboard?: InlineKeyboard): Promise<void>;
    answerCallbackQuery(id: string, text?: string): Promise<void>;
    sendChatAction(chatId: string, action: string): Promise<void>;
    downloadFile(fileId: string): Promise<Buffer>;
    sendVoice(chatId: string, audio: Buffer): Promise<void>;
}

interface ApiEnvelope<T> {
    ok: boolean;
    result?: T;
    description?: string;
    error_code?: number;
    parameters?: { retry_after?: number };
}

export class TelegramApi implements TelegramClient {
    constructor(
        private readonly token: string,
        private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
        private readonly base = "https://api.telegram.org",
    ) {}

    private async call<T>(method: string, body: Record<string, unknown> | FormData, signal?: AbortSignal): Promise<T> {
        const isForm = body instanceof FormData;
        const res = await this.fetchImpl(`${this.base}/bot${this.token}/${method}`, {
            method: "POST",
            headers: isForm ? undefined : { "Content-Type": "application/json" },
            body: isForm ? body : JSON.stringify(body),
            signal,
        });
        let envelope: ApiEnvelope<T>;
        try {
            envelope = (await res.json()) as ApiEnvelope<T>;
        } catch {
            throw new TelegramApiError(`Telegram ${method} returned an unreadable response (HTTP ${res.status})`, res.status);
        }
        if (!envelope.ok) {
            throw new TelegramApiError(envelope.description ?? `Telegram ${method} failed`, envelope.error_code ?? res.status, envelope.parameters?.retry_after);
        }
        return envelope.result as T;
    }

    getMe(): Promise<TelegramUser> {
        return this.call<TelegramUser>("getMe", {});
    }

    async deleteWebhook(): Promise<void> {
        await this.call("deleteWebhook", { drop_pending_updates: false });
    }

    getUpdates(offset: number, timeoutSec: number, signal?: AbortSignal): Promise<TelegramUpdate[]> {
        return this.call<TelegramUpdate[]>("getUpdates", {
            offset,
            timeout: timeoutSec,
            allowed_updates: ["message", "callback_query"],
        }, signal);
    }

    sendMessage(chatId: string, text: string, keyboard?: InlineKeyboard): Promise<TelegramMessage> {
        return this.call<TelegramMessage>("sendMessage", {
            chat_id: chatId,
            text,
            ...(keyboard ? { reply_markup: keyboard } : {}),
        });
    }

    async editMessageText(chatId: string, messageId: number, text: string, keyboard?: InlineKeyboard): Promise<void> {
        await this.call("editMessageText", {
            chat_id: chatId,
            message_id: messageId,
            text,
            reply_markup: keyboard ?? { inline_keyboard: [] },
        });
    }

    async answerCallbackQuery(id: string, text?: string): Promise<void> {
        await this.call("answerCallbackQuery", { callback_query_id: id, ...(text ? { text } : {}) });
    }

    async sendChatAction(chatId: string, action: string): Promise<void> {
        await this.call("sendChatAction", { chat_id: chatId, action });
    }

    async downloadFile(fileId: string): Promise<Buffer> {
        const file = await this.call<{ file_path?: string }>("getFile", { file_id: fileId });
        if (!file.file_path) throw new TelegramApiError("Telegram did not return a file path", 0);
        const res = await this.fetchImpl(`${this.base}/file/bot${this.token}/${file.file_path}`);
        if (!res.ok) throw new TelegramApiError(`Downloading the file failed (HTTP ${res.status})`, res.status);
        return Buffer.from(await res.arrayBuffer());
    }

    async sendVoice(chatId: string, audio: Buffer): Promise<void> {
        const form = new FormData();
        form.append("chat_id", chatId);
        form.append("voice", new Blob([new Uint8Array(audio)], { type: "audio/ogg" }), "reply.ogg");
        await this.call("sendVoice", form);
    }
}

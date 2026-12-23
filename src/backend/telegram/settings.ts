import { randomInt, timingSafeEqual } from "node:crypto";
import { repos } from "../db/repositories";

const KV_KEY = "telegram.settings";
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;
export const PAIRING_TTL_MS = 30 * 60_000;
export const MAX_PAIRING_ATTEMPTS = 5;

export interface StoredTelegram {
    enabled?: boolean;
    ownerChatId?: string;
    voiceReplies?: boolean;
    alerts?: boolean;
    pairingCode?: string;
    pairingExpiresAt?: number;
    pairingAttempts?: number;
}

export interface TelegramSettings {
    tokenSet: boolean;
    enabled: boolean;
    ownerChatId: string | null;
    ownerFromEnv: boolean;
    paired: boolean;
    voiceReplies: boolean;
    alerts: boolean;
}

export interface TelegramStore {
    read(): StoredTelegram;
    write(patch: Partial<StoredTelegram>): StoredTelegram;
}

export function kvStore(): TelegramStore {
    return {
        read: () => {
            try {
                return repos().kv.get<StoredTelegram>(KV_KEY) ?? {};
            } catch {
                return {};
            }
        },
        write: patch => {
            const next = { ...(repos().kv.get<StoredTelegram>(KV_KEY) ?? {}), ...patch };
            repos().kv.set(KV_KEY, next);
            return next;
        },
    };
}

export function memoryStore(initial: StoredTelegram = {}): TelegramStore {
    let state = { ...initial };
    return {
        read: () => ({ ...state }),
        write: patch => {
            state = { ...state, ...patch };
            return { ...state };
        },
    };
}

function truthy(value: string | undefined): boolean {
    return ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());
}

export function botToken(env: NodeJS.ProcessEnv = process.env): string {
    return env.TELEGRAM_BOT_TOKEN?.trim() ?? "";
}

export function normalizeChatId(value: unknown): string | null {
    if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
    if (typeof value === "string" && /^-?\d{1,20}$/.test(value.trim())) return value.trim();
    return null;
}

export function resolveSettings(env: NodeJS.ProcessEnv, stored: StoredTelegram): TelegramSettings {
    const tokenSet = botToken(env) !== "";
    const envOwner = normalizeChatId(env.TELEGRAM_OWNER_CHAT_ID);
    const ownerChatId = envOwner ?? normalizeChatId(stored.ownerChatId);
    const enabled = tokenSet && env.TELEGRAM_ENABLED?.trim() !== "0" && stored.enabled !== false;
    return {
        tokenSet,
        enabled,
        ownerChatId,
        ownerFromEnv: envOwner !== null,
        paired: ownerChatId !== null,
        voiceReplies: typeof stored.voiceReplies === "boolean" ? stored.voiceReplies : truthy(env.TELEGRAM_VOICE_REPLIES),
        alerts: stored.alerts !== false,
    };
}

export function generateCode(): string {
    let code = "";
    for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    return code;
}

export function normalizeCode(value: string): string {
    return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function codesMatch(expected: string, given: string): boolean {
    const a = Buffer.from(normalizeCode(expected));
    const b = Buffer.from(normalizeCode(given));
    return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

export function formatCode(code: string): string {
    return `${code.slice(0, 4)}-${code.slice(4)}`;
}

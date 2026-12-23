import { createHash } from "node:crypto";

export interface ConfirmationVerdict {
    blocked: boolean;
    summary?: string;
    error?: string;
}

interface Pending {
    key: string;
    summary: string;
    at: number;
}

interface Grant {
    key: string;
    at: number;
}

const TTL_MS = 2 * 60 * 1000;
const MAX_CONVERSATIONS = 200;

const AFFIRMATIVE = /^(?:yes|yeah|yep|yup|sure|ok|okay|go ahead|do it|please do|confirm(?:ed)?|proceed|affirmative|absolutely|of course|that's right|correct|sí|si|claro|adelante|házlo|hazlo|dale|vale|confirmo|confirmado|procede|por supuesto|correcto|exacto)(?![\p{L}\p{N}])/iu;
const NEGATIVE = /^(?:no|nope|nah|cancel|don't|do not|stop|negative|never mind|nevermind|abort|cancela|cancelar|déjalo|dejalo|para|detente|mejor no|nunca)(?![\p{L}\p{N}])/iu;

const DESTRUCTIVE_COMMAND = /(?:^|[;&|(`]|\bsudo|\bxargs)\s*(?:rm|rmdir|unlink|shred|mkfs[.\w]*|dd|wipefs|fdisk|parted|shutdown|reboot|halt|poweroff|truncate|chmod|chown|kill|killall|pkill|drop|format|del|erase)(?=\s|$)|>\s*\/|\bgit\s+(?:push|reset|clean|rebase|checkout\s+--)|--force|-rf\b|:\(\)\s*\{/i;

const ALWAYS: Record<string, (p: Record<string, unknown>) => string> = {
    delete_file: p => `delete the file ${str(p.path)}`,
    delete_event: p => `delete the calendar event ${str(p.id ?? p.title)}`,
    google_calendar_delete_event: p => `delete the calendar event ${str(p.eventId ?? p.id ?? p.title)}`,
    forget: p => `forget the memory ${str(p.id ?? p.query)}`,
    cancel_scheduled_task: p => `cancel the scheduled task ${str(p.id ?? p.taskId)}`,
    kill_process: p => `stop the process ${str(p.pid ?? p.name)}`,
    send_email: p => `send an email to ${str(p.to)}`,
    gmail_send: p => `send an email to ${str(p.to)}`,
    device_send_sms: p => `send a text message to ${str(p.number ?? p.to)}`,
    device_send_whatsapp_message: p => `send a WhatsApp message to ${str(p.contact ?? p.number ?? p.to)}`,
    device_call_number: p => `call ${str(p.number)}`,
    cancel_subagent: p => `cancel the running agent ${str(p.runId ?? p.id)}`,
};

function str(value: unknown): string {
    if (value === undefined || value === null) return "that item";
    const text = String(value).trim();
    return text ? text.slice(0, 80) : "that item";
}

export function irreversibleSummary(tool: string, params: Record<string, unknown>): string | null {
    const known = ALWAYS[tool];
    if (known) return known(params);
    if (tool === "run_command") {
        const command = String(params.command ?? "");
        return DESTRUCTIVE_COMMAND.test(command) ? `run the command ${command.slice(0, 80)}` : null;
    }
    if (tool === "http_request") {
        const method = String(params.method ?? "GET").toUpperCase();
        return method === "GET" || method === "HEAD" ? null : `send a ${method} request to ${str(params.url)}`;
    }
    if (/^(delete|remove|send|pay|purchase|transfer)_/.test(tool)) return `run ${tool.replace(/_/g, " ")}`;
    return null;
}

export function isAffirmative(text: string): boolean {
    const t = text.trim();
    return t.split(/\s+/).length <= 8 && AFFIRMATIVE.test(t);
}

export function isNegative(text: string): boolean {
    return NEGATIVE.test(text.trim());
}

function stable(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
    if (value && typeof value === "object") {
        return `{${Object.keys(value as object).sort().map(k => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`).join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}

export function confirmationKey(tool: string, params: Record<string, unknown>): string {
    return createHash("sha1").update(`${tool}\u0000${stable(params)}`).digest("hex").slice(0, 20);
}

export class SpokenConfirmations {
    private pending = new Map<string, Pending[]>();
    private grants = new Map<string, Grant[]>();

    constructor(private now: () => number = Date.now) {}

    check(conversationId: string, tool: string, params: Record<string, unknown>): ConfirmationVerdict {
        const summary = irreversibleSummary(tool, params);
        if (!summary) return { blocked: false };
        const key = confirmationKey(tool, params);
        const now = this.now();
        const grants = (this.grants.get(conversationId) ?? []).filter(g => now - g.at < TTL_MS);
        const hit = grants.findIndex(g => g.key === key);
        if (hit >= 0) {
            grants.splice(hit, 1);
            this.store(this.grants, conversationId, grants);
            return { blocked: false, summary };
        }
        const pending = (this.pending.get(conversationId) ?? []).filter(p => now - p.at < TTL_MS && p.key !== key);
        pending.push({ key, summary, at: now });
        this.store(this.pending, conversationId, pending);
        return {
            blocked: true,
            summary,
            error: `Spoken confirmation required before this irreversible action. Ask the owner one short yes-or-no question out loud, for example: "Shall I ${summary}?" Then stop and wait. Do not call ${tool} again until the owner says yes.`,
        };
    }

    onUtterance(conversationId: string, text: string): "granted" | "denied" | "none" {
        const now = this.now();
        const pending = (this.pending.get(conversationId) ?? []).filter(p => now - p.at < TTL_MS);
        this.pending.delete(conversationId);
        if (pending.length === 0) return "none";
        if (isAffirmative(text)) {
            const grants = (this.grants.get(conversationId) ?? []).filter(g => now - g.at < TTL_MS);
            for (const p of pending) grants.push({ key: p.key, at: now });
            this.store(this.grants, conversationId, grants);
            return "granted";
        }
        this.grants.delete(conversationId);
        return "denied";
    }

    forget(conversationId: string): void {
        this.pending.delete(conversationId);
        this.grants.delete(conversationId);
    }

    private store<T>(map: Map<string, T[]>, key: string, value: T[]): void {
        if (value.length === 0) map.delete(key);
        else map.set(key, value);
        if (map.size > MAX_CONVERSATIONS) map.delete(map.keys().next().value as string);
    }
}

export const spokenConfirmations = new SpokenConfirmations();

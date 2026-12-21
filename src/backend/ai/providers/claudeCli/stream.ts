import type { ChatStreamChunk, ChatUsage } from "../types";
import type { LimitInfo } from "./errors";

export interface RunSummary {
    sessionId?: string;
    model?: string;
    tools: string[];
    usage: ChatUsage;
    stopReason?: string;
    isError: boolean;
    errorText: string;
    resultText: string;
    limit?: LimitInfo;
    sawResult: boolean;
}

interface RawUsage {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
}

function promptOf(u: RawUsage | undefined): number {
    if (!u) return 0;
    return (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
}

export function normalizeStop(reason: string | null | undefined): string {
    if (reason === "end_turn" || reason === "stop_sequence") return "stop";
    if (reason === "max_tokens") return "length";
    if (reason === "tool_use") return "tool_calls";
    return "other";
}

export class StreamMapper {
    readonly summary: RunSummary = {
        tools: [], usage: { promptTokens: 0, completionTokens: 0 }, isError: false, errorText: "", resultText: "", sawResult: false,
    };
    private streamedMessages = new Set<string>();
    private currentMessage = "";
    private messageUsage = new Map<string, { prompt: number; completion: number }>();

    handle(ev: any): ChatStreamChunk[] {
        if (!ev || typeof ev !== "object") return [];
        switch (ev.type) {
            case "system": return this.system(ev);
            case "stream_event": return ev.parent_tool_use_id ? [] : this.streamEvent(ev.event);
            case "assistant": return ev.parent_tool_use_id ? [] : this.assistant(ev.message);
            case "rate_limit_event": this.rateLimit(ev.rate_limit_info); return [];
            case "result": this.result(ev); return [];
            default: return [];
        }
    }

    private system(ev: any): ChatStreamChunk[] {
        if (ev.subtype === "init") {
            this.summary.sessionId = ev.session_id ?? this.summary.sessionId;
            this.summary.model = ev.model ?? this.summary.model;
            if (Array.isArray(ev.tools)) this.summary.tools = ev.tools.filter((t: unknown) => typeof t === "string");
        }
        return [];
    }

    private streamEvent(ev: any): ChatStreamChunk[] {
        if (!ev) return [];
        if (ev.type === "message_start") {
            this.currentMessage = ev.message?.id ?? "";
            if (this.currentMessage) {
                this.streamedMessages.add(this.currentMessage);
                this.messageUsage.set(this.currentMessage, { prompt: promptOf(ev.message?.usage), completion: ev.message?.usage?.output_tokens ?? 0 });
            }
            return [];
        }
        if (ev.type === "content_block_delta") {
            const d = ev.delta ?? {};
            if (d.type === "text_delta" && d.text) return [{ content: d.text, thinking: "", done: false }];
            if (d.type === "thinking_delta" && d.thinking) return [{ content: "", thinking: d.thinking, done: false }];
            return [];
        }
        if (ev.type === "message_delta") {
            const entry = this.messageUsage.get(this.currentMessage);
            if (entry) {
                if (typeof ev.usage?.output_tokens === "number") entry.completion = ev.usage.output_tokens;
                const prompt = promptOf(ev.usage);
                if (prompt > 0) entry.prompt = prompt;
            }
            if (ev.delta?.stop_reason) this.summary.stopReason = ev.delta.stop_reason;
        }
        return [];
    }

    private assistant(message: any): ChatStreamChunk[] {
        if (!message) return [];
        const blocks: any[] = Array.isArray(message.content) ? message.content : [];
        const text = blocks.filter(b => b?.type === "text").map(b => String(b.text ?? "")).join("");
        if (message.model === "<synthetic>") {
            this.summary.errorText += (this.summary.errorText ? "\n" : "") + text;
            return [];
        }
        if (message.id && this.streamedMessages.has(message.id)) return [];
        return text ? [{ content: text, thinking: "", done: false }] : [];
    }

    private rateLimit(info: any): void {
        if (!info) return;
        if (info.status === "rejected" || !this.summary.limit) {
            this.summary.limit = { status: info.status, resetsAt: typeof info.resetsAt === "number" ? info.resetsAt : undefined, type: info.rateLimitType };
        }
    }

    private result(ev: any): void {
        const s = this.summary;
        s.sawResult = true;
        s.sessionId = ev.session_id ?? s.sessionId;
        s.isError = !!ev.is_error || (typeof ev.subtype === "string" && ev.subtype.startsWith("error"));
        s.resultText = typeof ev.result === "string" ? ev.result : "";
        if (s.isError) {
            const extra = Array.isArray(ev.errors) ? ev.errors.map(String).join("\n") : "";
            s.errorText = [s.errorText, s.resultText, extra].filter(Boolean).join("\n");
        }
        if (ev.stop_reason) s.stopReason = ev.stop_reason;
        if (ev.usage) {
            s.usage = { promptTokens: promptOf(ev.usage), completionTokens: ev.usage.output_tokens ?? 0 };
        }
    }

    finalUsage(): ChatUsage {
        const u = this.summary.usage;
        if (u.promptTokens > 0 || u.completionTokens > 0) return u;
        let prompt = 0;
        let completion = 0;
        for (const m of this.messageUsage.values()) {
            prompt += m.prompt;
            completion += m.completion;
        }
        return { promptTokens: prompt, completionTokens: completion };
    }
}

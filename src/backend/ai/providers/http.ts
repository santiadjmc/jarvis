import { randomUUID } from "crypto";
import { Agent, fetch as undiciFetch } from "undici";
import type { OllamaToolCall } from "../../types/ai";
import Log from "../../Log";
import type { FetchLike, FetchResponseLike } from "./types";

export interface PendingToolCall {
    id?: string;
    name: string;
    args: string;
}

export function streamDelta(value: string, emitted: string): string {
    if (!value) return "";
    if (value.startsWith(emitted)) return value.slice(emitted.length);
    if (emitted.endsWith(value)) return "";
    return value;
}

export function finalizeToolCalls(pending: Map<number, PendingToolCall>): OllamaToolCall[] {
    const out: OllamaToolCall[] = [];
    for (const [, call] of Array.from(pending.entries()).sort((a, b) => a[0] - b[0])) {
        let parsedArgs: Record<string, unknown> = {};
        if (call.args.trim()) {
            try {
                parsedArgs = JSON.parse(call.args);
            } catch {
                Log.warn("Failed to parse streamed tool call arguments", { name: call.name, raw: call.args.slice(0, 200) });
            }
        }
        out.push({
            // Unique per call: backends that omit ids would otherwise reuse call_0 every
            // turn, letting a late device result resolve the wrong turn's wait.
            id: call.id || `call_${randomUUID()}`,
            type: "function",
            function: { name: call.name, arguments: parsedArgs },
        });
    }
    return out;
}

export function trimTrailingSlash(url: string): string {
    return url.replace(/\/+$/, "");
}

export function createDispatcher(timeoutMs: number): Agent {
    return new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
}

export const defaultFetch: FetchLike = (url, init) => undiciFetch(url, init as any) as unknown as Promise<FetchResponseLike>;

export interface RequestOptions {
    fetchImpl: FetchLike;
    dispatcher?: unknown;
    headers: Record<string, string>;
}

/** JSON request with abort propagation and error-body surfacing (shared by all adapters). */
export async function jsonRequest(
    opts: RequestOptions,
    url: string,
    body: unknown,
    method: "GET" | "POST",
    signal: AbortSignal | undefined,
): Promise<FetchResponseLike> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener("abort", onAbort, { once: true });
    }

    let ok = false;
    try {
        const init: Parameters<FetchLike>[1] = {
            method,
            headers: { "Content-Type": "application/json", ...opts.headers },
            signal: controller.signal,
            dispatcher: opts.dispatcher,
        };
        if (body) init.body = JSON.stringify(body);
        const response = await opts.fetchImpl(url, init);
        if (!response.ok) {
            const text = await response.text().catch(() => "");
            throw new Error(`LLM request failed (${response.status}): ${text.slice(0, 300) || response.statusText}`);
        }
        ok = true;
        return response;
    } finally {
        // On success the listener stays attached for the life of the body, so
        // aborting the caller's signal still cancels a streaming response.
        if (signal && !ok) signal.removeEventListener("abort", onAbort);
    }
}

export interface SseEvent {
    event?: string;
    data: string;
}

/** Parse an SSE response body into events. Cancels the body when the consumer stops early. */
export async function* readSse(response: FetchResponseLike, signal?: AbortSignal): AsyncGenerator<SseEvent> {
    const reader = response.body?.getReader();
    if (!reader) throw new Error("No response body");
    const decoder = new TextDecoder();
    let buffer = "";
    let event: string | undefined;
    let data: string[] = [];
    const flush = (): SseEvent | null => {
        if (data.length === 0) { event = undefined; return null; }
        const ev = { event, data: data.join("\n") };
        event = undefined;
        data = [];
        return ev;
    };
    try {
        while (true) {
            if (signal?.aborted) break;
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";
            for (const raw of lines) {
                const line = raw.replace(/\r$/, "");
                if (line === "") {
                    const ev = flush();
                    if (ev) yield ev;
                } else if (line.startsWith("event:")) {
                    event = line.slice(6).trim();
                } else if (line.startsWith("data:")) {
                    // Neither OpenAI nor Anthropic send multi-line data, and some compatible servers omit
                    // the blank separator line, so every data line is its own event.
                    if (data.length) { const prev = flush(); if (prev) yield prev; }
                    data.push(line.slice(5).replace(/^ /, ""));
                }
            }
        }
        const tail = buffer.trim();
        if (tail.startsWith("data:")) data.push(tail.slice(5).trim());
        const ev = flush();
        if (ev) yield ev;
    } finally {
        reader.cancel().catch(() => {});
    }
}

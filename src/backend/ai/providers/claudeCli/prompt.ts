import { createHash } from "node:crypto";
import type { ImagePart, OllamaMessage } from "../../../types/ai";

const MAX_REPLAY_CHARS = 24000;
const MAX_MESSAGE_CHARS = 2400;

export interface PreparedPrompt {
    system: string;
    history: OllamaMessage[];
    latest: OllamaMessage[];
    images: ImagePart[];
}

export function anchorOf(text: string): string {
    return createHash("sha1").update(text.trim()).digest("hex").slice(0, 16);
}

export function preparePrompt(messages: OllamaMessage[]): PreparedPrompt {
    const system = messages.filter(m => m.role === "system").map(m => m.content).filter(Boolean).join("\n\n");
    const rest = messages.filter(m => m.role !== "system");
    let lastAssistant = -1;
    rest.forEach((m, i) => { if (m.role === "assistant") lastAssistant = i; });
    const history = rest.slice(0, lastAssistant + 1);
    const latest = rest.slice(lastAssistant + 1);
    const images = latest.flatMap(m => m.images ?? []);
    return { system, history, latest, images };
}

export function lastAssistantAnchor(history: OllamaMessage[]): string | undefined {
    for (let i = history.length - 1; i >= 0; i--) {
        if (history[i].role === "assistant") return anchorOf(history[i].content ?? "");
    }
    return undefined;
}

function clip(text: string): string {
    return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text;
}

function renderMessage(m: OllamaMessage): string {
    if (m.role === "user") return `User: ${clip(m.content)}`;
    if (m.role === "tool") return `Tool result${m.tool_name ? ` (${m.tool_name})` : ""}: ${clip(m.content)}`;
    const calls = (m.tool_calls ?? []).map(c => `[called ${c.function.name}]`).join(" ");
    return `Assistant: ${clip([m.content, calls].filter(Boolean).join(" "))}`;
}

export function renderReplay(history: OllamaMessage[]): string {
    const lines = history.map(renderMessage);
    const kept: string[] = [];
    let total = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
        total += lines[i].length + 1;
        if (total > MAX_REPLAY_CHARS) break;
        kept.unshift(lines[i]);
    }
    if (!kept.length) return "";
    const omitted = lines.length - kept.length;
    return `[Earlier conversation, replayed because the previous session is not available${omitted > 0 ? `; ${omitted} older message(s) omitted` : ""}]\n${kept.join("\n")}\n[End of earlier conversation]`;
}

export function renderLatest(latest: OllamaMessage[]): string {
    return latest.map(m => (m.role === "tool" ? renderMessage(m) : m.content)).filter(Boolean).join("\n\n");
}

export function userEnvelope(text: string, images: ImagePart[]): string {
    const content: unknown[] = images.map(img => ({ type: "image", source: { type: "base64", media_type: img.mime, data: img.data } }));
    content.push({ type: "text", text: text || "(no text)" });
    return `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
}

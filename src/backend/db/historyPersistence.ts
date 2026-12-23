import Log from "../Log";
import type { Conversation, ConversationMessage } from "../types/ai";
import { deriveTitle } from "../utils/sessionTitle";
import type { MessageRecord } from "./conversationRepository";
import { repos } from "./repositories";
import { decodeImageRefs, encodeImageRefs } from "../attachments/refs";

export interface SessionSnapshot {
    id: string;
    sessionId: string;
    clientId: string;
    title: string | null;
    updatedAt: number;
    messageCount: number;
}

const MAX_RESTORED_MESSAGES = 80;
const FALLBACK_TAIL = 12;
const SUMMARY_PREFIX = "[Conversation summary so far]";

/**
 * Write-behind of the in-memory conversation state into SQLite. Best effort:
 * a database problem is logged and must never break a chat turn.
 * Disable with JARVIS_HISTORY_PERSIST=0.
 */
function enabled(): boolean {
    return process.env.JARVIS_HISTORY_PERSIST !== "0";
}

function guard(what: string, fn: () => void): void {
    if (!enabled()) return;
    try {
        fn();
    } catch (err: any) {
        Log.warn(`History persistence failed (${what})`, { error: err.message });
    }
}

export function persistConversationCreated(conv: Conversation): void {
    guard("conversation", () => repos().conversations.upsertConversation({
        id: conv.id, sessionId: conv.sessionId, clientId: conv.clientId, model: conv.model, systemPrompt: conv.systemPrompt,
        createdAt: conv.createdAt, updatedAt: conv.updatedAt,
    }));
}

export function persistModelOverride(conversationId: string, model: string | null): void {
    guard("model override", () => { repos().conversations.setModelOverride(conversationId, model); });
}

export function persistSystemPrompt(conversationId: string, prompt: string): void {
    guard("system prompt", () => { repos().conversations.setSystemPrompt(conversationId, prompt); });
}

export function snapshotSession(id: string): SessionSnapshot | null {
    if (!enabled()) return null;
    try {
        const record = repos().conversations.getConversation(id);
        if (!record) return null;
        return { id: record.id, sessionId: record.sessionId, clientId: record.clientId, title: record.title, updatedAt: record.updatedAt, messageCount: record.messageCount };
    } catch (err: any) {
        Log.warn("History snapshot failed", { error: err.message });
        return null;
    }
}

export function persistMessage(conv: Conversation, message: ConversationMessage): SessionSnapshot | null {
    guard("message", () => {
        const { conversations } = repos();
        if (!conversations.getConversation(conv.id)) persistConversationCreated(conv);
        conversations.appendMessage(conv.id, {
            role: message.role,
            content: message.content,
            createdAt: message.timestamp,
            model: message.model ?? null,
            toolCalls: message.toolCalls ?? null,
            toolResults: message.toolResults ?? null,
            toolName: message.tool_name ?? null,
            toolCallId: message.tool_call_id ?? null,
            promptTokens: message.usage?.promptTokens ?? null,
            completionTokens: message.usage?.completionTokens ?? null,
            imageRef: encodeImageRefs(message.images),
        });
        if (conv.provenance?.tainted) conversations.markTainted(conv.id);
        if (message.role === "user" && !conv.title) {
            const title = deriveTitle(message.content);
            if (title && !conversations.getConversation(conv.id)?.title) {
                conversations.setTitle(conv.id, title);
                conv.title = title;
            }
        }
    });
    return snapshotSession(conv.id);
}

export function persistReplaceLastAssistant(conv: Conversation, content: string | null): void {
    guard("spoken reply", () => { repos().conversations.replaceLastAssistant(conv.id, content); });
}

export function persistCompaction(conv: Conversation, summary: string, messagesSummarized: number, keptMessages: number): void {
    guard("compaction", () => {
        const { conversations } = repos();
        if (!conversations.getConversation(conv.id)) persistConversationCreated(conv);
        conversations.recordCompaction(conv.id, summary, messagesSummarized, Date.now(), keptMessages);
    });
}

function toConversationMessage(r: MessageRecord): ConversationMessage {
    const message: ConversationMessage = { role: r.role, content: r.content, timestamp: r.createdAt };
    if (r.model) message.model = r.model;
    if (r.toolCalls) message.toolCalls = r.toolCalls as ConversationMessage["toolCalls"];
    if (r.toolResults) message.toolResults = r.toolResults;
    if (r.toolName) message.tool_name = r.toolName;
    if (r.toolCallId) message.tool_call_id = r.toolCallId;
    const images = decodeImageRefs(r.imageRef);
    if (images.length > 0) message.images = images;
    if (r.promptTokens !== null && r.completionTokens !== null) message.usage = { promptTokens: r.promptTokens, completionTokens: r.completionTokens };
    return message;
}

function withoutLeadingTools(messages: ConversationMessage[]): ConversationMessage[] {
    let start = 0;
    while (start < messages.length && messages[start].role === "tool") start++;
    return messages.slice(start);
}

export function loadConversation(owner: string, sessionId: string, fallbackPrompt: string, model: string): Conversation | undefined {
    if (!enabled()) return undefined;
    try {
        const { conversations } = repos();
        const record = conversations.findBySession(owner, sessionId);
        if (!record) return undefined;

        const systemPrompt = record.systemPrompt ?? fallbackPrompt;
        const compaction = conversations.compactions(record.id).pop();
        const messages: ConversationMessage[] = [];
        if (systemPrompt) messages.push({ role: "system", content: systemPrompt, timestamp: record.createdAt });

        let tail: MessageRecord[];
        if (compaction) {
            messages.push({
                role: "assistant",
                content: `${SUMMARY_PREFIX}\n${compaction.summary}`,
                timestamp: compaction.createdAt,
                model: record.model ?? model,
            });
            const room = MAX_RESTORED_MESSAGES - messages.length;
            tail = compaction.keptFromSeq !== null
                ? conversations.messagesFrom(record.id, Math.max(1, compaction.keptFromSeq), room)
                : conversations.messages(record.id, { limit: Math.min(room, FALLBACK_TAIL) });
        } else {
            tail = conversations.messages(record.id, { limit: MAX_RESTORED_MESSAGES - messages.length });
        }
        messages.push(...withoutLeadingTools(tail.map(toConversationMessage)));

        const conversation: Conversation = {
            id: record.id,
            sessionId: record.sessionId,
            clientId: record.clientId,
            messages,
            systemPrompt,
            model: record.model ?? model,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
        };
        if (record.title) conversation.title = record.title;
        if (record.modelOverride) conversation.modelOverride = record.modelOverride;
        if (record.tainted) conversation.provenance = { tainted: true, sources: new Set(["restored"]) };
        return conversation;
    } catch (err: any) {
        Log.warn("History restore failed", { error: err.message });
        return undefined;
    }
}

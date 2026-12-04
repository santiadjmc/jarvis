import Log from "../Log";
import type { Conversation, ConversationMessage } from "../types/ai";
import { repos } from "./repositories";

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

export function persistMessage(conv: Conversation, message: ConversationMessage): void {
    guard("message", () => {
        const { conversations } = repos();
        // Conversations restored/created before persistence was on get their row lazily.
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
        });
        if (conv.provenance?.tainted) conversations.markTainted(conv.id);
    });
}

export function persistCompaction(conv: Conversation, summary: string, messagesSummarized: number): void {
    guard("compaction", () => {
        const { conversations } = repos();
        if (!conversations.getConversation(conv.id)) persistConversationCreated(conv);
        conversations.recordCompaction(conv.id, summary, messagesSummarized);
    });
}

import conversationManager from "../../ai/ConversationManager";
import { repos } from "../../db/repositories";
import type { ProactiveMessageRecord } from "../../db/simpleRepositories";
import Log from "../../Log";

export const PROACTIVE_SESSION_ID = "jarvis-proactive";
export const PROACTIVE_SESSION_TITLE = "Jarvis";
export const PENDING_LIMIT = 50;

export function proactiveRetentionMs(): number {
    const parsed = parseInt(process.env.JARVIS_PROACTIVE_RETENTION_DAYS ?? "", 10);
    const days = Number.isFinite(parsed) && parsed >= 1 ? parsed : 30;
    return days * 24 * 60 * 60 * 1000;
}

export interface ProactiveEntryInput {
    taskId: string | null;
    title: string;
    firedAt: number;
    status: "ok" | "failed";
    content: string;
}

export interface SessionContext {
    systemPrompt: string;
    model: string;
}

export function recordProactive(owner: string, input: ProactiveEntryInput, session: SessionContext, now: number = Date.now()): ProactiveMessageRecord {
    const { proactive, conversations } = repos();
    const entry = proactive.insert({
        owner,
        taskId: input.taskId,
        title: input.title,
        firedAt: input.firedAt,
        status: input.status,
        content: input.content,
        createdAt: now,
    });
    try {
        proactive.pruneOlderThan(now - proactiveRetentionMs());
        const conversation = conversationManager.getOrCreate(owner, PROACTIVE_SESSION_ID, session.systemPrompt, session.model);
        if (!conversation.title) {
            conversations.setTitle(conversation.id, PROACTIVE_SESSION_TITLE);
            conversation.title = PROACTIVE_SESSION_TITLE;
        }
        conversationManager.addMessage(conversation.id, {
            role: "assistant",
            content: input.status === "ok" ? input.content : `${input.title}: ${input.content}`,
            timestamp: input.firedAt,
            model: session.model,
        });
    } catch (err: any) {
        Log.warn("Proactive session write failed", { error: err.message });
    }
    return entry;
}

export function pendingFor(owner: string, now: number = Date.now()): ProactiveMessageRecord[] {
    repos().proactive.pruneOlderThan(now - proactiveRetentionMs());
    return repos().proactive.listUnread(owner, PENDING_LIMIT);
}

export function ackProactive(owner: string, ids: string[], now: number = Date.now()): number {
    return repos().proactive.markRead(owner, ids, now);
}

export function wireEntry(entry: ProactiveMessageRecord) {
    return {
        id: entry.id,
        taskId: entry.taskId ?? undefined,
        title: entry.title,
        firedAt: entry.firedAt,
        status: entry.status,
        content: entry.content,
    };
}


import { v4 as uuid } from "uuid";
import type { Conversation, ConversationMessage } from "../types/ai";
import { estimateMessageTokens, estimateTokens } from "../utils/tokens";
import Log from "../Log";
import { loadConversation, persistCompaction, persistConversationCreated, persistMessage, persistModelOverride, persistReplaceLastAssistant, persistSystemPrompt, snapshotSession, type SessionSnapshot } from "../db/historyPersistence";
import { ownedBy } from "../db/conversationRepository";
import { repos } from "../db/repositories";
import streamManager from "../server/ws/StreamManager";
import { liveImageIndexes } from "../attachments/context";

const IMAGE_TOKEN_ESTIMATE = 1200;

interface CompactPlan {
    toSummarize: ConversationMessage[];
    keepTail: ConversationMessage[];
    /** Last message at snapshot time; anything after it was added during summarization. */
    snapshotLast?: ConversationMessage;
}

/** Reads a positive numeric env var, falling back when unset or invalid (NaN would disable comparisons). */
function envNumber(name: string, fallback: number, parse: (value: string) => number): number {
    const parsed = parse(process.env[name] || "");
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

class ConversationManager {
    private conversations = new Map<string, Conversation>();
    private sessionIndex = new Map<string, Set<string>>();
    private compacting = new Set<string>();
    private pendingOverrides = new Map<string, string>();
    private compactedAt = new Map<string, number>();
    private readonly MAX_MESSAGES = 80;
    private readonly MAX_CONVERSATIONS = 1000;
    private readonly CLEANUP_INTERVAL = 300000;
    private readonly COMPACT_TAIL = 12;
    private cleanupTimer: NodeJS.Timeout | null = null;
    private sessionListeners = new Set<(snapshot: SessionSnapshot) => void>();

    onSessionUpdated(listener: (snapshot: SessionSnapshot) => void): () => void {
        this.sessionListeners.add(listener);
        return () => { this.sessionListeners.delete(listener); };
    }

    private emitSessionUpdated(snapshot: SessionSnapshot | null): void {
        if (!snapshot) return;
        for (const listener of this.sessionListeners) {
            try {
                listener(snapshot);
            } catch (err: any) {
                Log.warn("Session listener failed", { error: err.message });
            }
        }
    }

    private register(conversation: Conversation): void {
        this.conversations.set(conversation.id, conversation);
        if (!this.sessionIndex.has(conversation.sessionId)) {
            this.sessionIndex.set(conversation.sessionId, new Set());
        }
        this.sessionIndex.get(conversation.sessionId)!.add(conversation.id);
    }

    private isBusy(conversationId: string): boolean {
        if (this.compacting.has(conversationId)) return true;
        return streamManager.getAll().some(s => s.sessionId === conversationId);
    }

    start(): void {
        this.cleanupTimer = setInterval(() => this.cleanup(), this.CLEANUP_INTERVAL);
        Log.info("ConversationManager started");
    }

    create(clientId: string, sessionId: string, systemPrompt: string, model: string): Conversation {
        const id = uuid();
        const conversation: Conversation = {
            id,
            sessionId,
            clientId,
            messages: [],
            systemPrompt,
            model,
            createdAt: Date.now(),
            updatedAt: Date.now(),
        };

        const pendingKey = this.overrideKey(clientId, sessionId);
        const pending = this.pendingOverrides.get(pendingKey);
        if (pending) {
            conversation.modelOverride = pending;
            this.pendingOverrides.delete(pendingKey);
        }

        if (systemPrompt) {
            conversation.messages.push({
                role: "system",
                content: systemPrompt,
                timestamp: Date.now(),
            });
        }

        this.register(conversation);

        persistConversationCreated(conversation);
        if (conversation.modelOverride) persistModelOverride(conversation.id, conversation.modelOverride);
        this.enforceLimits();
        return conversation;
    }

    private overrideKey(owner: string, sessionId: string): string {
        return `${owner}\u0000${sessionId}`;
    }

    getModelOverride(owner: string, sessionId: string): string | undefined {
        const live = this.getBySession(sessionId, owner);
        if (live) return live.modelOverride;
        try {
            const record = repos().conversations.findBySession(owner, sessionId);
            if (record) return record.modelOverride ?? undefined;
        } catch (err: any) {
            Log.warn("Model override lookup failed", { error: err.message });
        }
        return this.pendingOverrides.get(this.overrideKey(owner, sessionId));
    }

    setModelOverride(owner: string, sessionId: string, model: string | null): void {
        const live = this.getBySession(sessionId, owner);
        if (live) {
            if (model) live.modelOverride = model;
            else delete live.modelOverride;
            persistModelOverride(live.id, model);
            return;
        }
        let record = null;
        try {
            record = repos().conversations.findBySession(owner, sessionId);
        } catch (err: any) {
            Log.warn("Model override lookup failed", { error: err.message });
        }
        if (record) {
            persistModelOverride(record.id, model);
            return;
        }
        const key = this.overrideKey(owner, sessionId);
        if (model) this.pendingOverrides.set(key, model);
        else this.pendingOverrides.delete(key);
    }

    setSystemPrompt(conversationId: string, systemPrompt: string): void {
        const conv = this.conversations.get(conversationId);
        if (!conv || conv.systemPrompt === systemPrompt) return;
        conv.systemPrompt = systemPrompt;
        if (conv.messages[0]?.role === "system") conv.messages[0] = { ...conv.messages[0], content: systemPrompt };
        else conv.messages.unshift({ role: "system", content: systemPrompt, timestamp: Date.now() });
        persistSystemPrompt(conversationId, systemPrompt);
    }

    getBySession(sessionId: string, clientId?: string): Conversation | undefined {
        const ids = this.sessionIndex.get(sessionId);
        if (ids && ids.size > 0) {
            const matchingIds = Array.from(ids).reverse();
            for (const id of matchingIds) {
                const conversation = this.conversations.get(id);
                if (conversation && (!clientId || ownedBy(conversation.clientId, clientId))) return conversation;
            }
        }
        return undefined;
    }

    restore(clientId: string, sessionId: string, systemPrompt: string, model: string): Conversation | undefined {
        const restored = loadConversation(clientId, sessionId, systemPrompt, model);
        if (!restored) return undefined;
        const live = this.conversations.get(restored.id);
        if (live) return live;
        this.register(restored);
        this.enforceLimits(restored.id);
        return restored;
    }

    get(conversationId: string): Conversation | undefined {
        return this.conversations.get(conversationId);
    }

    addMessage(conversationId: string, message: ConversationMessage): void {
        const conv = this.conversations.get(conversationId);
        if (!conv) return;

        conv.messages.push(message);
        conv.updatedAt = Date.now();
        const snapshot = persistMessage(conv, message);

        if (conv.messages.length > this.MAX_MESSAGES) {
            // Keep the system prompt and the compaction summary pinned, and never
            // start the kept tail with orphaned tool results.
            const head: ConversationMessage[] = [];
            let i = 0;
            if (conv.messages[i]?.role === "system") head.push(conv.messages[i++]);
            if (conv.messages[i]?.role === "assistant" && conv.messages[i].content.startsWith("[Conversation summary so far]")) {
                head.push(conv.messages[i++]);
            }
            let tail = conv.messages.slice(-(this.MAX_MESSAGES - head.length));
            while (tail.length > 0 && tail[0].role === "tool") tail = tail.slice(1);
            conv.messages = [...head, ...tail];
        }
        this.emitSessionUpdated(snapshot);
    }

    reconcileSpoken(conversationId: string, spoken: string, notBefore: number, model?: string): "replaced" | "removed" | "added" | "none" {
        const conv = this.conversations.get(conversationId);
        const last = conv?.messages[conv.messages.length - 1];
        if (!conv || !last || last.timestamp < notBefore) return "none";
        const text = spoken.trim();
        if (last.role === "assistant" && !last.toolCalls?.length) {
            if (!text) {
                conv.messages.pop();
                persistReplaceLastAssistant(conv, null);
                return "removed";
            }
            if (last.content === text) return "none";
            last.content = text;
            delete last.thinkingBlocks;
            persistReplaceLastAssistant(conv, text);
            return "replaced";
        }
        if (last.role === "user" && text) {
            this.addMessage(conversationId, { role: "assistant", content: text, timestamp: Date.now(), ...(model ? { model } : {}) });
            return "added";
        }
        return "none";
    }

    getMessages(conversationId: string): ConversationMessage[] {
        return this.conversations.get(conversationId)?.messages || [];
    }

    getOrCreate(clientId: string, sessionId: string | undefined, systemPrompt: string, model: string): Conversation {
        const sid = sessionId || `default-${clientId}`;
        const existing = this.getBySession(sid, clientId) ?? this.restore(clientId, sid, systemPrompt, model);
        if (existing) {
            if (existing.model !== model) existing.model = model;
            return existing;
        }
        return this.create(clientId, sid, systemPrompt, model);
    }

    delete(conversationId: string): boolean {
        const conv = this.conversations.get(conversationId);
        if (!conv) return false;

        this.conversations.delete(conversationId);
        this.compactedAt.delete(conversationId);
        this.compacting.delete(conversationId);
        const session = this.sessionIndex.get(conv.sessionId);
        if (session) {
            session.delete(conversationId);
            if (session.size === 0) this.sessionIndex.delete(conv.sessionId);
        }
        return true;
    }

    discard(conversationId: string): void {
        this.delete(conversationId);
        try {
            repos().conversations.deleteConversation(conversationId);
        } catch (err: any) {
            Log.warn("Conversation discard failed", { error: err.message });
        }
    }

    removeSession(owner: string, sessionId: string): { removed: boolean; conversationIds: string[] } {
        this.pendingOverrides.delete(this.overrideKey(owner, sessionId));
        const ids = new Set<string>();
        for (const id of this.sessionIndex.get(sessionId) ?? []) {
            const conv = this.conversations.get(id);
            if (conv && ownedBy(conv.clientId, owner)) ids.add(id);
        }
        let dbIds: string[] = [];
        try {
            dbIds = repos().conversations.deleteSession(owner, sessionId);
        } catch (err: any) {
            Log.warn("Session delete failed", { error: err.message });
        }
        for (const id of dbIds) ids.add(id);
        for (const id of ids) this.delete(id);
        return { removed: ids.size > 0, conversationIds: Array.from(ids) };
    }

    renameSession(owner: string, sessionId: string, title: string): boolean {
        const record = repos().conversations.findBySession(owner, sessionId);
        if (!record) return false;
        repos().conversations.setTitle(record.id, title);
        const live = this.conversations.get(record.id);
        if (live) live.title = title;
        this.emitSessionUpdated(snapshotSession(record.id));
        return true;
    }

    getClientConversations(clientId: string): Conversation[] {
        return Array.from(this.conversations.values())
            .filter(c => c.clientId === clientId)
            .sort((a, b) => b.updatedAt - a.updatedAt);
    }

    private enforceLimits(keepId?: string): void {
        if (this.conversations.size <= this.MAX_CONVERSATIONS) return;
        const sorted = Array.from(this.conversations.values())
            .filter(c => c.id !== keepId && !this.isBusy(c.id))
            .sort((a, b) => a.updatedAt - b.updatedAt);
        const toRemove = sorted.slice(0, this.conversations.size - this.MAX_CONVERSATIONS);
        for (const conv of toRemove) {
            this.delete(conv.id);
        }
    }

    private cleanup(): void {
        const now = Date.now();
        const oneHour = 3600000;
        for (const [id, conv] of this.conversations) {
            if (now - conv.updatedAt > oneHour && conv.messages.length <= 2 && !this.isBusy(id)) {
                this.delete(id);
            }
        }
    }

    stop(): void {
        if (this.cleanupTimer) {
            clearInterval(this.cleanupTimer);
            this.cleanupTimer = null;
        }
    }

    getStats(): { totalConversations: number; activeSessions: number } {
        return {
            totalConversations: this.conversations.size,
            activeSessions: this.sessionIndex.size,
        };
    }

    usesImageRef(ref: string): boolean {
        for (const conv of this.conversations.values()) {
            if (conv.messages.some(m => m.images?.some(i => i.ref === ref))) return true;
        }
        return false;
    }

    estimateTokens(conversationId: string): number {
        const conv = this.conversations.get(conversationId);
        if (!conv) return 0;
        let total = 0;
        for (const index of liveImageIndexes(conv.messages)) total += conv.messages[index].images!.length * IMAGE_TOKEN_ESTIMATE;
        for (const msg of conv.messages) {
            total += estimateMessageTokens(msg.role, msg.content);
            if (Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
                total += estimateTokens(JSON.stringify(msg.toolCalls));
            }
            if (Array.isArray(msg.toolResults) && msg.toolResults.length > 0) {
                total += estimateTokens(JSON.stringify(msg.toolResults));
            }
        }
        return total;
    }

    isCompacting(conversationId: string): boolean {
        return this.compacting.has(conversationId);
    }

    setCompacting(conversationId: string, value: boolean): void {
        if (value) this.compacting.add(conversationId);
        else this.compacting.delete(conversationId);
    }

    shouldCompact(conversationId: string, estimatedTokens: number, maxContext: number): boolean {
        const conv = this.conversations.get(conversationId);
        if (!conv) return false;
        const nonSystem = conv.messages.length - 1;
        if (nonSystem <= this.COMPACT_TAIL + 4) return false;

        const threshold = envNumber("JARVIS_COMPACT_THRESHOLD", 0.55, parseFloat);
        const safe = maxContext * threshold;
        if (estimatedTokens < safe) return false;

        const batch = envNumber("JARVIS_COMPACT_BATCH", 10, v => parseInt(v, 10));
        const lastAt = this.compactedAt.get(conversationId);
        const urgent = estimatedTokens > maxContext * 0.85;
        if (lastAt !== undefined && conv.messages.length < lastAt + batch && !urgent) return false;
        return true;
    }

    prepareCompact(conversationId: string): CompactPlan {
        const conv = this.conversations.get(conversationId);
        if (!conv) return { toSummarize: [], keepTail: [] };

        const messages = conv.messages;
        const nonSystem = messages[0]?.role === "system" ? messages.slice(1) : messages;
        if (nonSystem.length <= this.COMPACT_TAIL) {
            return { toSummarize: [], keepTail: nonSystem };
        }

        const summarizeCount = nonSystem.length - this.COMPACT_TAIL;
        const toSummarize = nonSystem.slice(0, summarizeCount);
        let keepTail = nonSystem.slice(summarizeCount);

        while (keepTail.length > 0 && keepTail[0].role === "tool") {
            keepTail = keepTail.slice(1);
        }

        return { toSummarize, keepTail, snapshotLast: messages[messages.length - 1] };
    }

    applyCompaction(conversationId: string, summaryContent: string, keepTail: ConversationMessage[], snapshotLast?: ConversationMessage): void {
        const conv = this.conversations.get(conversationId);
        if (!conv) return;
        const previousLength = conv.messages.length;

        // Summarization is slow and concurrent requests keep appending; carry
        // those messages over instead of dropping them.
        let appended: ConversationMessage[] = [];
        if (snapshotLast) {
            const idx = conv.messages.lastIndexOf(snapshotLast);
            if (idx === -1) {
                Log.warn("Skipping compaction: conversation changed too much while summarizing", { conversationId });
                return;
            }
            appended = conv.messages.slice(idx + 1);
        }

        const summaryMessage: ConversationMessage = {
            role: "assistant",
            content: `[Conversation summary so far]\n${summaryContent.trim()}`,
            timestamp: Date.now(),
            model: conv.model,
        };

        const messages = conv.messages[0]?.role === "system" ? [conv.messages[0]] : [];
        conv.messages = [...messages, summaryMessage, ...keepTail, ...appended];
        conv.updatedAt = Date.now();
        this.compactedAt.set(conversationId, conv.messages.length);
        persistCompaction(conv, summaryContent.trim(), Math.max(0, previousLength - messages.length - keepTail.length - appended.length), keepTail.length + appended.length);

        Log.info("Conversation compacted", {
            conversationId,
            previousMessages: previousLength,
            keptMessages: conv.messages.length,
        });
    }

    getLatestUserMessage(conversationId: string): string | null {
        const conv = this.conversations.get(conversationId);
        if (!conv) return null;
        for (let i = conv.messages.length - 1; i >= 0; i--) {
            if (conv.messages[i].role === "user") return conv.messages[i].content;
        }
        return null;
    }
}

const conversationManager = new ConversationManager();
export default conversationManager;

import { statSync } from "fs";
import { LATEST_VERSION, currentVersion } from "./migrations";
import { resolveDbPath } from "./connection";
import { repos } from "./repositories";
import type { ConversationRecord, HistoryHit, MessageRecord } from "./conversationRepository";
import type { MemoryRecord } from "./memoryRepository";

/**
 * Data API for tooling (the future CLI, dashboards): inspect, search, export and
 * clear what Jarvis has stored. Pure functions over the shared database; no I/O
 * besides SQLite. Embeddings are never included in exports (large, derived).
 */

export interface DataStats {
    dbPath: string;
    dbSizeBytes: number | null;
    schemaVersion: number;
    latestSchemaVersion: number;
    memories: { total: number; trusted: number; untrusted: number; pinned: number; embedded: number };
    conversations: { conversations: number; messages: number; compactions: number };
    tasks: number;
    events: number;
    subagentRuns: number;
}

export function getStats(): DataStats {
    const r = repos();
    const path = resolveDbPath();
    let size: number | null = null;
    try { size = path === ":memory:" ? null : statSync(path).size; } catch { /* not created yet */ }
    return {
        dbPath: path,
        dbSizeBytes: size,
        schemaVersion: currentVersion(r.db),
        latestSchemaVersion: LATEST_VERSION,
        memories: r.memories.stats(),
        conversations: r.conversations.stats(),
        tasks: r.tasks.count(),
        events: r.calendar.count(),
        subagentRuns: r.subagentRuns.list({ limit: 100000 }).length,
    };
}

export function listMemories(opts: { limit?: number; offset?: number; pinnedOnly?: boolean } = {}): MemoryRecord[] {
    return repos().memories.list(opts);
}

export function getMemory(id: string): MemoryRecord | null {
    return repos().memories.get(id);
}

/** Keyword (FTS5) search without embeddings, so it works offline and never calls the model. */
export function searchMemories(query: string, limit = 10): MemoryRecord[] {
    return repos().memories.searchHybrid(query, null, { limit }).map(h => h.memory);
}

export function deleteMemory(id: string): boolean {
    return repos().memories.delete(id);
}

export function setMemoryPinned(id: string, pinned: boolean): boolean {
    return repos().memories.update(id, { pinned });
}

export function listConversations(opts: { clientId?: string; limit?: number; offset?: number } = {}): ConversationRecord[] {
    return repos().conversations.listConversations(opts);
}

export function searchConversations(query: string, opts: { clientId?: string; limit?: number } = {}): Array<{ conversation: ConversationRecord; snippet: string }> {
    return repos().conversations.searchConversations(query, opts);
}

export function searchMessages(query: string, opts: { clientId?: string; limit?: number } = {}): HistoryHit[] {
    return repos().conversations.searchMessages(query, opts);
}

export function getConversation(id: string, opts: { messageLimit?: number } = {}): { conversation: ConversationRecord; messages: MessageRecord[] } | null {
    const conversation = repos().conversations.getConversation(id);
    if (!conversation) return null;
    return { conversation, messages: repos().conversations.messages(id, { limit: opts.messageLimit ?? 1000 }) };
}

export function deleteConversation(id: string): boolean {
    return repos().conversations.deleteConversation(id);
}

export type ClearScope = "memories" | "history" | "tasks" | "calendar" | "everything";

/** Deletes data and returns how many top-level rows were removed per area. */
export function clearData(scope: ClearScope): Record<string, number> {
    const r = repos();
    const out: Record<string, number> = {};
    if (scope === "memories" || scope === "everything") out.memories = r.memories.deleteAll();
    if (scope === "history" || scope === "everything") out.conversations = r.conversations.deleteAll();
    if (scope === "tasks" || scope === "everything") out.tasks = r.tasks.deleteAll();
    if (scope === "calendar" || scope === "everything") out.events = r.calendar.deleteAll();
    if (scope === "everything") {
        out.subagentRuns = r.subagentRuns.deleteAll();
        // Keep operational settings in `kv`, except the JSON-import markers' data is already gone anyway.
    }
    return out;
}

export interface ExportBundle {
    exportedAt: string;
    schemaVersion: number;
    memories: MemoryRecord[];
    conversations: Array<ConversationRecord & { messages: MessageRecord[]; compactions: Array<{ summary: string; messagesSummarized: number; createdAt: number }> }>;
    tasks: unknown[];
    events: unknown[];
    subagentRuns: unknown[];
    settings: Record<string, unknown>;
}

export function exportAll(opts: { includeMessages?: boolean } = {}): ExportBundle {
    const r = repos();
    const includeMessages = opts.includeMessages !== false;
    return {
        exportedAt: new Date().toISOString(),
        schemaVersion: currentVersion(r.db),
        memories: r.memories.list({ limit: 1_000_000 }),
        conversations: r.conversations.listConversations({ limit: 1_000_000 }).map(c => ({
            ...c,
            messages: includeMessages ? r.conversations.messages(c.id, { limit: 1_000_000 }) : [],
            compactions: r.conversations.compactions(c.id),
        })),
        tasks: r.tasks.list(),
        events: r.calendar.list(),
        subagentRuns: r.subagentRuns.list({ limit: 1_000_000 }),
        settings: r.kv.all(),
    };
}

export function exportJson(opts: { includeMessages?: boolean } = {}): string {
    return JSON.stringify(exportAll(opts), null, 2);
}

import type { DatabaseSync } from "node:sqlite";
import { transaction, ftsQuery, parseJson, type Row } from "./util";

export interface ConversationRecord {
    id: string;
    sessionId: string;
    clientId: string;
    model: string | null;
    systemPrompt: string | null;
    modelOverride: string | null;
    summary: string | null;
    title: string | null;
    tainted: boolean;
    messageCount: number;
    createdAt: number;
    updatedAt: number;
}

export interface MessageRecord {
    id: number;
    conversationId: string;
    seq: number;
    role: "system" | "user" | "assistant" | "tool";
    content: string;
    createdAt: number;
    model: string | null;
    toolCalls: unknown[] | null;
    toolResults: unknown[] | null;
    toolName: string | null;
    toolCallId: string | null;
    promptTokens: number | null;
    completionTokens: number | null;
    imageRef: string | null;
}

export interface SessionSummary {
    id: string;
    sessionId: string;
    title: string | null;
    modelOverride: string | null;
    createdAt: number;
    updatedAt: number;
    messageCount: number;
    preview: string;
}

export interface CompactionRecord {
    summary: string;
    messagesSummarized: number;
    createdAt: number;
    keptFromSeq: number | null;
}

export interface NewMessage {
    role: MessageRecord["role"];
    content: string;
    createdAt?: number;
    model?: string | null;
    toolCalls?: unknown[] | null;
    toolResults?: unknown[] | null;
    toolName?: string | null;
    toolCallId?: string | null;
    promptTokens?: number | null;
    completionTokens?: number | null;
    imageRef?: string | null;
}

export interface HistoryHit {
    message: MessageRecord;
    conversation: ConversationRecord;
    /** Short excerpt around the match. */
    snippet: string;
}

function toConversation(r: Row): ConversationRecord {
    return {
        id: r.id, sessionId: r.session_id, clientId: r.client_id, model: r.model ?? null,
        systemPrompt: r.system_prompt ?? null, modelOverride: r.model_override ?? null, summary: r.summary ?? null, title: r.title ?? null, tainted: !!r.tainted,
        messageCount: r.message_count, createdAt: r.created_at, updatedAt: r.updated_at,
    };
}

function toMessage(r: Row): MessageRecord {
    return {
        id: r.id, conversationId: r.conversation_id, seq: r.seq, role: r.role, content: r.content, createdAt: r.created_at,
        model: r.model ?? null, toolCalls: parseJson<unknown[] | null>(r.tool_calls, null), toolResults: parseJson<unknown[] | null>(r.tool_results, null),
        toolName: r.tool_name ?? null, toolCallId: r.tool_call_id ?? null, promptTokens: r.prompt_tokens ?? null, completionTokens: r.completion_tokens ?? null,
        imageRef: r.image_ref ?? null,
    };
}

function ownerMatch(column: string): string {
    return `(${column} = ? OR ${column} LIKE ? ESCAPE '\\')`;
}

function ownerParams(owner: string): [string, string] {
    return [owner, `${owner.replace(/[\\%_]/g, c => `\\${c}`)}:%`];
}

export function ownedBy(clientId: string, owner: string): boolean {
    return clientId === owner || clientId.startsWith(`${owner}:`);
}

function snippet(content: string, tokens: string[], width = 160): string {
    const lower = content.toLowerCase();
    let at = -1;
    for (const t of tokens) {
        const i = lower.indexOf(t);
        if (i !== -1 && (at === -1 || i < at)) at = i;
    }
    const start = Math.max(0, (at === -1 ? 0 : at) - 40);
    const text = content.slice(start, start + width).replace(/\s+/g, " ").trim();
    return `${start > 0 ? "…" : ""}${text}${start + width < content.length ? "…" : ""}`;
}

export class ConversationRepository {
    constructor(private db: DatabaseSync) {}

    upsertConversation(c: { id: string; sessionId: string; clientId: string; model?: string | null; systemPrompt?: string | null; createdAt?: number; updatedAt?: number }): void {
        const now = Date.now();
        this.db.prepare(`INSERT INTO conversations (id, session_id, client_id, model, system_prompt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET model = COALESCE(excluded.model, model), updated_at = excluded.updated_at`)
            .run(c.id, c.sessionId, c.clientId, c.model ?? null, c.systemPrompt ?? null, c.createdAt ?? now, c.updatedAt ?? now);
    }

    getConversation(id: string): ConversationRecord | null {
        const r = this.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as Row | undefined;
        return r ? toConversation(r) : null;
    }

    /** Appends a message, assigning the next sequence number. System prompts are stored on the conversation instead. */
    appendMessage(conversationId: string, m: NewMessage): MessageRecord | null {
        if (m.role === "system") return null;
        return transaction(this.db, () => {
            const next = (this.db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM messages WHERE conversation_id = ?").get(conversationId) as Row).n;
            const at = m.createdAt ?? Date.now();
            const res = this.db.prepare(`INSERT INTO messages (conversation_id, seq, role, content, created_at, model, tool_calls, tool_results, tool_name, tool_call_id, prompt_tokens, completion_tokens, image_ref)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
                conversationId, next, m.role, m.content, at, m.model ?? null,
                m.toolCalls?.length ? JSON.stringify(m.toolCalls) : null, m.toolResults?.length ? JSON.stringify(m.toolResults) : null,
                m.toolName ?? null, m.toolCallId ?? null, m.promptTokens ?? null, m.completionTokens ?? null, m.imageRef ?? null,
            );
            this.db.prepare("UPDATE conversations SET message_count = message_count + 1, updated_at = ? WHERE id = ?").run(at, conversationId);
            return toMessage(this.db.prepare("SELECT * FROM messages WHERE id = ?").get(Number(res.lastInsertRowid)) as Row);
        });
    }

    replaceLastAssistant(conversationId: string, content: string | null): boolean {
        return transaction(this.db, () => {
            const row = this.db.prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT 1").get(conversationId) as Row | undefined;
            if (!row || row.role !== "assistant" || row.tool_calls) return false;
            this.db.prepare("DELETE FROM messages WHERE id = ?").run(row.id);
            if (content === null) {
                this.db.prepare("UPDATE conversations SET message_count = MAX(0, message_count - 1) WHERE id = ?").run(conversationId);
                return true;
            }
            this.db.prepare(`INSERT INTO messages (conversation_id, seq, role, content, created_at, model, tool_calls, tool_results, tool_name, tool_call_id, prompt_tokens, completion_tokens, image_ref)
                VALUES (?, ?, 'assistant', ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, NULL)`).run(conversationId, row.seq, content, row.created_at, row.model ?? null, row.prompt_tokens ?? null, row.completion_tokens ?? null);
            return true;
        });
    }

    messages(conversationId: string, opts: { limit?: number; beforeSeq?: number } = {}): MessageRecord[] {
        const rows = this.db.prepare(`SELECT * FROM (SELECT * FROM messages WHERE conversation_id = ? ${opts.beforeSeq ? "AND seq < ?" : ""} ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC`)
            .all(...(opts.beforeSeq ? [conversationId, opts.beforeSeq, opts.limit ?? 1000] : [conversationId, opts.limit ?? 1000])) as Row[];
        return rows.map(toMessage);
    }

    imageRefInUse(ref: string): boolean {
        return !!this.db.prepare("SELECT 1 FROM messages WHERE image_ref LIKE ? LIMIT 1").get(`%${ref}%`);
    }

    markTainted(conversationId: string): void {
        this.db.prepare("UPDATE conversations SET tainted = 1 WHERE id = ?").run(conversationId);
    }

    recordCompaction(conversationId: string, summary: string, messagesSummarized: number, at = Date.now(), keptMessages?: number): void {
        transaction(this.db, () => {
            const keptFromSeq = keptMessages === undefined
                ? null
                : (this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM messages WHERE conversation_id = ?").get(conversationId) as Row).n - keptMessages + 1;
            this.db.prepare("INSERT INTO compactions (conversation_id, summary, messages_summarized, created_at, kept_from_seq) VALUES (?, ?, ?, ?, ?)").run(conversationId, summary, messagesSummarized, at, keptFromSeq);
            this.db.prepare("UPDATE conversations SET summary = ?, updated_at = ? WHERE id = ?").run(summary, at, conversationId);
        });
    }

    compactions(conversationId: string): CompactionRecord[] {
        return (this.db.prepare("SELECT * FROM compactions WHERE conversation_id = ? ORDER BY id").all(conversationId) as Row[])
            .map(r => ({ summary: r.summary, messagesSummarized: r.messages_summarized, createdAt: r.created_at, keptFromSeq: r.kept_from_seq ?? null }));
    }

    findBySession(owner: string, sessionId: string): ConversationRecord | null {
        const r = this.db.prepare(`SELECT * FROM conversations WHERE session_id = ? AND ${ownerMatch("client_id")} ORDER BY updated_at DESC, rowid DESC LIMIT 1`)
            .get(sessionId, ...ownerParams(owner)) as Row | undefined;
        return r ? toConversation(r) : null;
    }

    setModelOverride(id: string, model: string | null): boolean {
        return this.db.prepare("UPDATE conversations SET model_override = ? WHERE id = ?").run(model, id).changes > 0;
    }

    setSystemPrompt(id: string, prompt: string): boolean {
        return this.db.prepare("UPDATE conversations SET system_prompt = ? WHERE id = ?").run(prompt, id).changes > 0;
    }

    setTitle(id: string, title: string | null): boolean {
        return this.db.prepare("UPDATE conversations SET title = ? WHERE id = ?").run(title, id).changes > 0;
    }

    messagesFrom(conversationId: string, fromSeq: number, limit: number): MessageRecord[] {
        const rows = this.db.prepare("SELECT * FROM (SELECT * FROM messages WHERE conversation_id = ? AND seq >= ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC")
            .all(conversationId, fromSeq, limit) as Row[];
        return rows.map(toMessage);
    }

    messagesPage(conversationId: string, opts: { beforeSeq?: number; limit: number }): { messages: MessageRecord[]; nextBeforeSeq?: number } {
        const rows = this.messages(conversationId, { beforeSeq: opts.beforeSeq, limit: opts.limit + 1 });
        if (rows.length <= opts.limit) return { messages: rows };
        const messages = rows.slice(1);
        return { messages, nextBeforeSeq: messages[0].seq };
    }

    listSessions(owner: string, opts: { limit: number; before?: { updatedAt: number; id: string }; query?: string }): { sessions: SessionSummary[]; next?: { updatedAt: number; id: string } } {
        const where: string[] = [ownerMatch("c.client_id")];
        const params: Array<string | number> = [...ownerParams(owner)];
        where.push(`NOT EXISTS (SELECT 1 FROM conversations n WHERE n.session_id = c.session_id AND n.client_id = c.client_id
            AND (n.updated_at > c.updated_at OR (n.updated_at = c.updated_at AND n.rowid > c.rowid)))`);
        if (opts.before) {
            where.push("(c.updated_at < ? OR (c.updated_at = ? AND c.id < ?))");
            params.push(opts.before.updatedAt, opts.before.updatedAt, opts.before.id);
        }
        const text = opts.query?.trim();
        if (text) {
            const fts = ftsQuery(text);
            const like = `%${text.replace(/[\\%_]/g, ch => `\\${ch}`)}%`;
            const clauses = ["c.title LIKE ? ESCAPE '\\'", "c.session_id LIKE ? ESCAPE '\\'"];
            params.push(like, like);
            if (fts) {
                clauses.push("c.id IN (SELECT m.conversation_id FROM messages_fts f JOIN messages m ON m.id = f.rowid WHERE messages_fts MATCH ?)");
                params.push(fts);
            }
            where.push(`(${clauses.join(" OR ")})`);
        }
        params.push(opts.limit + 1);
        const rows = this.db.prepare(`SELECT c.*, (SELECT content FROM messages m WHERE m.conversation_id = c.id AND m.role IN ('user', 'assistant') ORDER BY m.seq DESC LIMIT 1) AS preview
            FROM conversations c WHERE ${where.join(" AND ")} ORDER BY c.updated_at DESC, c.id DESC LIMIT ?`).all(...params) as Row[];
        const page = rows.slice(0, opts.limit);
        const sessions = page.map(r => ({
            id: r.id, sessionId: r.session_id, title: r.title ?? null, modelOverride: r.model_override ?? null, createdAt: r.created_at, updatedAt: r.updated_at,
            messageCount: r.message_count, preview: String(r.preview ?? ""),
        }));
        const last = page[page.length - 1];
        return { sessions, next: rows.length > opts.limit && last ? { updatedAt: last.updated_at, id: last.id } : undefined };
    }

    deleteSession(owner: string, sessionId: string): string[] {
        return transaction(this.db, () => {
            const ids = (this.db.prepare(`SELECT id FROM conversations WHERE session_id = ? AND ${ownerMatch("client_id")}`).all(sessionId, ...ownerParams(owner)) as Row[]).map(r => r.id as string);
            for (const id of ids) this.db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
            return ids;
        });
    }

    listConversations(opts: { clientId?: string; limit?: number; offset?: number } = {}): ConversationRecord[] {
        const rows = this.db.prepare(`SELECT * FROM conversations ${opts.clientId ? "WHERE client_id = ?" : ""} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
            .all(...(opts.clientId ? [opts.clientId] : []), opts.limit ?? 50, opts.offset ?? 0) as Row[];
        return rows.map(toConversation);
    }

    deleteConversation(id: string): boolean {
        return this.db.prepare("DELETE FROM conversations WHERE id = ?").run(id).changes > 0;
    }

    pruneOlderThan(before: number): number {
        return Number(this.db.prepare("DELETE FROM conversations WHERE updated_at < ?").run(before).changes);
    }

    deleteAll(): number {
        return Number(this.db.prepare("DELETE FROM conversations").run().changes);
    }

    /** Keyword search over past user/assistant messages (FTS5 bm25), optionally per client. */
    searchMessages(query: string, opts: { limit?: number; clientId?: string; owner?: string; excludeConversationId?: string } = {}): HistoryHit[] {
        const q = ftsQuery(query);
        if (!q) return [];
        const params: Array<string | number> = [q];
        let extra = "";
        if (opts.clientId) { extra += " AND c.client_id = ?"; params.push(opts.clientId); }
        if (opts.owner) { extra += ` AND ${ownerMatch("c.client_id")}`; params.push(...ownerParams(opts.owner)); }
        if (opts.excludeConversationId) { extra += " AND c.id != ?"; params.push(opts.excludeConversationId); }
        params.push(opts.limit ?? 10);
        const rows = this.db.prepare(`SELECT m.*, c.id AS c_id FROM messages_fts f JOIN messages m ON m.id = f.rowid JOIN conversations c ON c.id = m.conversation_id
            WHERE messages_fts MATCH ? ${extra} ORDER BY bm25(messages_fts) LIMIT ?`).all(...params) as Row[];
        const tokens = (q.match(/"([^"]+)"/g) ?? []).map(s => s.slice(1, -1));
        return rows.map(r => {
            const message = toMessage(r);
            return { message, conversation: this.getConversation(r.c_id)!, snippet: snippet(message.content, tokens) };
        });
    }

    /** Conversations whose messages match the query, best match first. */
    searchConversations(query: string, opts: { limit?: number; clientId?: string } = {}): Array<{ conversation: ConversationRecord; snippet: string }> {
        const seen = new Set<string>();
        const out: Array<{ conversation: ConversationRecord; snippet: string }> = [];
        for (const hit of this.searchMessages(query, { limit: (opts.limit ?? 10) * 5, clientId: opts.clientId })) {
            if (seen.has(hit.conversation.id)) continue;
            seen.add(hit.conversation.id);
            out.push({ conversation: hit.conversation, snippet: hit.snippet });
            if (out.length >= (opts.limit ?? 10)) break;
        }
        return out;
    }

    stats(): { conversations: number; messages: number; compactions: number } {
        const n = (t: string) => (this.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as Row).n as number;
        return { conversations: n("conversations"), messages: n("messages"), compactions: n("compactions") };
    }
}

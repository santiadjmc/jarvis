import type { DatabaseSync } from "node:sqlite";

export interface SessionRecord {
    sessionId: string;
    anchor: string;
    turns: number;
    toolsHash: string;
}

const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export class SessionStore {
    private pruned = false;

    constructor(private db: () => DatabaseSync, private providerId: string, private now: () => number = Date.now) {}

    private prune(): void {
        if (this.pruned) return;
        this.pruned = true;
        this.db().prepare("DELETE FROM claude_cli_sessions WHERE provider_id = ? AND updated_at < ?").run(this.providerId, this.now() - MAX_AGE_MS);
    }

    get(conversationId: string): SessionRecord | undefined {
        this.prune();
        const row = this.db().prepare("SELECT session_id, anchor, turns, tools_hash FROM claude_cli_sessions WHERE provider_id = ? AND conversation_id = ?").get(this.providerId, conversationId) as { session_id: string; anchor: string; turns: number; tools_hash: string } | undefined;
        return row ? { sessionId: row.session_id, anchor: row.anchor, turns: row.turns, toolsHash: row.tools_hash } : undefined;
    }

    put(conversationId: string, record: SessionRecord): void {
        const t = this.now();
        this.db().prepare(
            `INSERT INTO claude_cli_sessions (provider_id, conversation_id, session_id, anchor, turns, tools_hash, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (provider_id, conversation_id) DO UPDATE SET session_id = excluded.session_id, anchor = excluded.anchor, turns = excluded.turns, tools_hash = excluded.tools_hash, updated_at = excluded.updated_at`,
        ).run(this.providerId, conversationId, record.sessionId, record.anchor, record.turns, record.toolsHash, t, t);
    }

    delete(conversationId: string): void {
        this.db().prepare("DELETE FROM claude_cli_sessions WHERE provider_id = ? AND conversation_id = ?").run(this.providerId, conversationId);
    }
}

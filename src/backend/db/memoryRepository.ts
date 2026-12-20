import type { DatabaseSync } from "node:sqlite";
import { v4 as uuid } from "uuid";
import { transaction, contentHash, cosine, fromBlob, ftsQuery, parseJson, queryTokens, toBlob, type Row } from "./util";

export interface MemoryRecord {
    id: string;
    content: string;
    type: "fact" | "note";
    source: string | null;
    untrusted: boolean;
    importance: number;
    pinned: boolean;
    accessCount: number;
    lastAccessedAt: number | null;
    tags: string[];
    createdAt: number;
    updatedAt: number;
}

export interface NewMemory {
    id?: string;
    content: string;
    type?: "fact" | "note";
    source?: string | null;
    untrusted?: boolean;
    importance?: number;
    pinned?: boolean;
    tags?: string[];
    createdAt?: number;
    updatedAt?: number;
    accessCount?: number;
    lastAccessedAt?: number | null;
    embedding?: ArrayLike<number> | null;
    embeddingModel?: string | null;
}

export interface MemoryHit {
    memory: MemoryRecord;
    /** Final blended relevance in 0..1 (what callers see as `score`). */
    score: number;
    /** Raw cosine similarity, when an embedding comparison was possible. */
    similarity: number | null;
    /** Fraction of query terms present in the content. */
    coverage: number;
}

export interface HybridSearchOptions {
    limit?: number;
    /** Minimum cosine similarity for a purely semantic hit (keyword hits bypass it). */
    minScore?: number;
    trustedOnly?: boolean;
    now?: number;
    embeddingModel?: string;
}

function toRecord(r: Row): MemoryRecord {
    return {
        id: r.id,
        content: r.content,
        type: r.type === "note" ? "note" : "fact",
        source: r.source ?? null,
        untrusted: !!r.untrusted,
        importance: r.importance,
        pinned: !!r.pinned,
        accessCount: r.access_count,
        lastAccessedAt: r.last_accessed_at ?? null,
        tags: parseJson<string[]>(r.tags, []),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
    };
}

export interface Candidate {
    similarity: number | null;
    coverage: number;
    /** 0-based position in the FTS bm25 ordering, null if FTS did not return it. */
    ftsRank: number | null;
    createdAt: number;
    importance: number;
    pinned: boolean;
    accessCount: number;
}

export const RANK_WEIGHTS = { semantic: 0.6, keyword: 0.4 };
const HALF_LIFE_MS = 90 * 24 * 3600 * 1000;

/** Relevance (query match only) blended from embedding similarity and keyword coverage, 0..1. */
export function relevance(c: Candidate): number {
    const sim = c.similarity === null ? null : Math.max(0, c.similarity);
    const ftsBonus = c.ftsRank === null ? 0 : 1 / (1 + 0.05 * c.ftsRank);
    const kw = c.coverage * ftsBonus;
    if (sim === null) return kw;
    return RANK_WEIGHTS.semantic * sim + RANK_WEIGHTS.keyword * kw;
}

/** Final ranking value: relevance modulated by recency, importance, pinning and usage. */
export function rankScore(c: Candidate, now: number): number {
    const age = Math.max(0, now - c.createdAt);
    const recency = Math.pow(0.5, age / HALF_LIFE_MS);
    const usage = Math.min(1, Math.log1p(c.accessCount) / Math.log(11));
    const boost = 0.5 * c.importance + 0.3 * recency + 0.2 * usage + (c.pinned ? 0.25 : 0);
    return relevance(c) * (0.8 + 0.2 * Math.min(1, boost));
}

export class MemoryRepository {
    constructor(private db: DatabaseSync) {}

    insert(m: NewMemory): MemoryRecord {
        const now = Date.now();
        const id = m.id ?? uuid();
        const createdAt = m.createdAt ?? now;
        transaction(this.db, () => {
            this.db.prepare(`INSERT INTO memories (id, content, content_hash, type, source, untrusted, importance, pinned, access_count, last_accessed_at, tags, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
                id, m.content, contentHash(m.content), m.type ?? "fact", m.source ?? null, m.untrusted ? 1 : 0,
                m.importance ?? 0.5, m.pinned ? 1 : 0, m.accessCount ?? 0, m.lastAccessedAt ?? null,
                JSON.stringify(m.tags ?? []), createdAt, m.updatedAt ?? createdAt,
            );
            if (m.embedding && m.embedding.length > 0) this.setEmbedding(id, m.embedding, m.embeddingModel ?? "unknown");
        });
        return this.get(id)!;
    }

    get(id: string): MemoryRecord | null {
        const r = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as Row | undefined;
        return r ? toRecord(r) : null;
    }

    count(): number {
        return (this.db.prepare("SELECT COUNT(*) AS n FROM memories").get() as Row).n;
    }

    list(opts: { limit?: number; offset?: number; trustedOnly?: boolean; pinnedOnly?: boolean } = {}): MemoryRecord[] {
        const where: string[] = [];
        if (opts.trustedOnly) where.push("untrusted = 0");
        if (opts.pinnedOnly) where.push("pinned = 1");
        const rows = this.db.prepare(`SELECT * FROM memories ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC, seq DESC LIMIT ? OFFSET ?`)
            .all(opts.limit ?? 50, opts.offset ?? 0) as Row[];
        return rows.map(toRecord);
    }

    findByHash(content: string, untrusted: boolean): MemoryRecord | null {
        const r = this.db.prepare("SELECT * FROM memories WHERE content_hash = ? AND untrusted = ? LIMIT 1").get(contentHash(content), untrusted ? 1 : 0) as Row | undefined;
        return r ? toRecord(r) : null;
    }

    update(id: string, patch: { content?: string; importance?: number; pinned?: boolean; tags?: string[]; type?: "fact" | "note"; embedding?: ArrayLike<number> | null; embeddingModel?: string | null; updatedAt?: number }): boolean {
        const existing = this.get(id);
        if (!existing) return false;
        transaction(this.db, () => {
            const content = patch.content ?? existing.content;
            this.db.prepare("UPDATE memories SET content = ?, content_hash = ?, importance = ?, pinned = ?, tags = ?, type = ?, updated_at = ? WHERE id = ?").run(
                content, contentHash(content), patch.importance ?? existing.importance, (patch.pinned ?? existing.pinned) ? 1 : 0,
                JSON.stringify(patch.tags ?? existing.tags), patch.type ?? existing.type, patch.updatedAt ?? Date.now(), id,
            );
            if (patch.embedding && patch.embedding.length > 0) this.setEmbedding(id, patch.embedding, patch.embeddingModel ?? "unknown");
            else if (patch.content !== undefined && patch.content !== existing.content && patch.embedding === null) this.deleteEmbedding(id);
        });
        return true;
    }

    delete(id: string): boolean {
        return this.db.prepare("DELETE FROM memories WHERE id = ?").run(id).changes > 0;
    }

    deleteAll(): number {
        return Number(this.db.prepare("DELETE FROM memories").run().changes);
    }

    setEmbedding(id: string, vec: ArrayLike<number>, model: string): void {
        this.db.prepare("INSERT OR REPLACE INTO memory_embeddings (memory_id, model, dim, vector) VALUES (?, ?, ?, ?)").run(id, model, vec.length, toBlob(vec));
    }

    deleteEmbedding(id: string): void {
        this.db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ?").run(id);
    }

    getEmbedding(id: string): { model: string; vector: Float32Array } | null {
        const r = this.db.prepare("SELECT model, vector FROM memory_embeddings WHERE memory_id = ?").get(id) as Row | undefined;
        return r ? { model: r.model, vector: fromBlob(r.vector) } : null;
    }

    markAccessed(ids: string[], now = Date.now()): void {
        if (ids.length === 0) return;
        const stmt = this.db.prepare("UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?");
        transaction(this.db, () => { for (const id of ids) stmt.run(now, id); });
    }

    /** Drops the oldest unpinned memories beyond `max`. Returns how many were removed. */
    evictOverflow(max: number): number {
        const over = this.count() - max;
        if (over <= 0) return 0;
        return Number(this.db.prepare(`DELETE FROM memories WHERE id IN (SELECT id FROM memories WHERE pinned = 0 ORDER BY importance ASC, created_at ASC, seq ASC LIMIT ?)`).run(over).changes);
    }

    /** Nearest neighbour among same-dimension embeddings (used for dedupe). */
    nearest(vec: ArrayLike<number>, untrusted: boolean, model: string): { memory: MemoryRecord; similarity: number } | null {
        let best: { id: string; similarity: number } | null = null;
        const rows = this.db.prepare(`SELECT e.memory_id AS id, e.vector AS vector FROM memory_embeddings e JOIN memories m ON m.id = e.memory_id WHERE e.model = ? AND e.dim = ? AND m.untrusted = ?`)
            .all(model, vec.length, untrusted ? 1 : 0) as Row[];
        for (const r of rows) {
            const s = cosine(vec, fromBlob(r.vector));
            if (!best || s > best.similarity) best = { id: r.id, similarity: s };
        }
        if (!best) return null;
        const memory = this.get(best.id);
        return memory ? { memory, similarity: best.similarity } : null;
    }

    /** bm25-ordered ids matching the query (most relevant first). */
    ftsSearch(query: string, limit = 50, trustedOnly = false): string[] {
        const q = ftsQuery(query);
        if (!q) return [];
        const rows = this.db.prepare(`SELECT m.id AS id FROM memories_fts f JOIN memories m ON m.seq = f.rowid
            WHERE memories_fts MATCH ? ${trustedOnly ? "AND m.untrusted = 0" : ""} ORDER BY bm25(memories_fts) LIMIT ?`).all(q, limit) as Row[];
        return rows.map(r => r.id);
    }

    /**
     * Hybrid recall: FTS5 bm25 candidates ∪ embedding neighbours, scored by
     * `relevance` and ordered by `rankScore`. Without a query vector it is
     * keyword-only (with a substring fallback), like the old no-embedding path.
     */
    searchHybrid(query: string, queryVec: ArrayLike<number> | null, opts: HybridSearchOptions = {}): MemoryHit[] {
        const limit = opts.limit ?? 5;
        const minScore = opts.minScore ?? 0.35;
        const now = opts.now ?? Date.now();
        const tokens = queryTokens(query);
        const ftsIds = this.ftsSearch(query, 100, !!opts.trustedOnly);
        const ftsRank = new Map(ftsIds.map((id, i) => [id, i]));

        const sims = new Map<string, number>();
        const semantic = !!queryVec && queryVec.length > 0 && !!opts.embeddingModel;
        if (semantic) {
            const rows = this.db.prepare(`SELECT e.memory_id AS id, e.vector AS vector FROM memory_embeddings e JOIN memories m ON m.id = e.memory_id
                WHERE e.model = ? AND e.dim = ? ${opts.trustedOnly ? "AND m.untrusted = 0" : ""}`).all(opts.embeddingModel!, queryVec!.length) as Row[];
            for (const r of rows) sims.set(r.id, cosine(queryVec!, fromBlob(r.vector)));
        }

        const ids = new Set<string>([...ftsRank.keys(), ...sims.keys()]);
        const hits: Array<MemoryHit & { rank: number }> = [];
        const get = this.db.prepare("SELECT * FROM memories WHERE id = ?");
        for (const id of ids) {
            const row = get.get(id) as Row | undefined;
            if (!row) continue;
            const memory = toRecord(row);
            const lower = memory.content.toLowerCase();
            const coverage = tokens.length ? tokens.filter(t => lower.includes(t)).length / tokens.length : 0;
            const similarity = sims.has(id) ? sims.get(id)! : null;
            const keywordHit = ftsRank.has(id) && coverage >= 0.5;
            const semanticHit = similarity !== null && similarity >= minScore;
            if (!keywordHit && !semanticHit) continue;
            const cand: Candidate = {
                similarity, coverage, ftsRank: ftsRank.get(id) ?? null,
                createdAt: memory.createdAt, importance: memory.importance, pinned: memory.pinned, accessCount: memory.accessCount,
            };
            hits.push({ memory, similarity, coverage, score: Math.min(1, relevance(cand)), rank: rankScore(cand, now) });
        }

        if (hits.length === 0 && !semantic) {
            // FTS found nothing and there are no embeddings: last-resort substring scan.
            const q = query.trim().toLowerCase();
            if (q) {
                const rows = this.db.prepare(`SELECT * FROM memories WHERE instr(lower(content), ?) > 0 ${opts.trustedOnly ? "AND untrusted = 0" : ""} ORDER BY created_at DESC LIMIT ?`).all(q, limit) as Row[];
                for (const r of rows) hits.push({ memory: toRecord(r), similarity: null, coverage: 1, score: 1, rank: 1 });
            }
        }

        hits.sort((a, b) => b.rank - a.rank || b.memory.createdAt - a.memory.createdAt);
        return hits.slice(0, limit).map(({ rank: _rank, ...h }) => h);
    }

    adoptLegacyEmbeddings(legacyName: string, model: string): number {
        if (!legacyName || !model || legacyName === model) return 0;
        return Number(this.db.prepare("UPDATE memory_embeddings SET model = ? WHERE model = ?").run(model, legacyName).changes);
    }

    countNeedingEmbedding(model: string): number {
        const r = this.db.prepare(`SELECT COUNT(*) AS n FROM memories m LEFT JOIN memory_embeddings e ON e.memory_id = m.id AND e.model = ? WHERE e.memory_id IS NULL`).get(model) as Row;
        return r.n;
    }

    listNeedingEmbedding(model: string, limit: number, afterSeq = 0): Array<{ id: string; content: string; seq: number }> {
        return this.db.prepare(`SELECT m.id AS id, m.content AS content, m.seq AS seq FROM memories m LEFT JOIN memory_embeddings e ON e.memory_id = m.id AND e.model = ?
            WHERE e.memory_id IS NULL AND m.seq > ? ORDER BY m.seq ASC LIMIT ?`).all(model, afterSeq, limit) as Array<{ id: string; content: string; seq: number }>;
    }

    embeddingModels(): Array<{ model: string; count: number }> {
        return (this.db.prepare("SELECT model, COUNT(*) AS count FROM memory_embeddings GROUP BY model ORDER BY count DESC").all() as Row[]).map(r => ({ model: r.model, count: r.count }));
    }

    stats(): { total: number; trusted: number; untrusted: number; pinned: number; embedded: number } {
        const r = this.db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(untrusted = 0), 0) AS trusted, COALESCE(SUM(untrusted = 1), 0) AS untrusted, COALESCE(SUM(pinned), 0) AS pinned FROM memories`).get() as Row;
        const e = (this.db.prepare("SELECT COUNT(*) AS n FROM memory_embeddings").get() as Row).n;
        return { total: r.total, trusted: r.trusted, untrusted: r.untrusted, pinned: r.pinned, embedded: e };
    }
}

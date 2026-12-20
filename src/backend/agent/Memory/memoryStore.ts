import llmClient from "../../ai/LLMClient";
import Log from "../../Log";
import { repos } from "../../db/repositories";
import type { MemoryRecord } from "../../db/memoryRepository";

export interface MemoryEntry {
    id: string;
    content: string;
    type: "fact" | "note";
    createdAt: number;
    /** Stored from a conversation that had ingested external content (sec M2). */
    untrusted?: boolean;
    source?: string;
}

export interface MemoryOrigin {
    untrusted: boolean;
    source?: string;
}

export interface MemorySearchResult {
    id: string;
    content: string;
    score: number;
    createdAt: number;
    untrusted?: true;
}

export interface AddMemoryOptions {
    importance?: number;
    pinned?: boolean;
    tags?: string[];
}

export interface AddMemoryResult {
    id: string;
    /** An identical (or near-identical) memory already existed; no new row was created. */
    deduplicated: boolean;
    /** The existing memory's wording was replaced by the newer, near-identical one. */
    merged: boolean;
}

function maxEntries(): number {
    const n = parseInt(process.env.JARVIS_MEMORY_MAX || "", 10);
    return Number.isFinite(n) && n > 0 ? n : 2000;
}

function dedupeSimilarity(): number {
    const n = parseFloat(process.env.JARVIS_MEMORY_DEDUPE_SIM || "");
    return Number.isFinite(n) && n > 0 && n <= 1 ? n : 0.93;
}

let warnedNoEmbedding = false;

async function embed(text: string): Promise<{ vector: number[]; model: string } | null> {
    const model = llmClient.getEmbeddingId();
    if (!model) {
        if (!warnedNoEmbedding) {
            warnedNoEmbedding = true;
            Log.warn("No embedding role is set; memories are stored and recalled by keyword only");
        }
        return null;
    }
    try {
        const vector = await llmClient.embedSingle(text);
        if (llmClient.getEmbeddingId() !== model) return null;
        return { vector, model };
    } catch (err: any) {
        Log.warn("Memory embedding failed", { error: err.message });
        return null;
    }
}

function toResult(m: MemoryRecord, score: number): MemorySearchResult {
    return { id: m.id, content: m.content, score, createdAt: m.createdAt, ...(m.untrusted ? { untrusted: true as const } : {}) };
}

/**
 * Stores a memory. Exact duplicates (same normalised text and trust level) and
 * near-duplicates (embedding similarity ≥ JARVIS_MEMORY_DEDUPE_SIM, default 0.93)
 * are folded into the existing row instead of piling up. Trusted and untrusted
 * memories are never merged with each other, so provenance can't be laundered.
 */
export async function addMemoryDetailed(content: string, type: "fact" | "note" = "fact", origin?: MemoryOrigin, opts: AddMemoryOptions = {}): Promise<AddMemoryResult> {
    const embedded = await embed(content);
    const embedding = embedded?.vector ?? null;
    const model = embedded?.model ?? null;
    const untrusted = !!origin?.untrusted;
    const { memories } = repos();

    const exact = memories.findByHash(content, untrusted);
    if (exact) {
        memories.update(exact.id, { importance: Math.max(exact.importance, opts.importance ?? 0), pinned: exact.pinned || !!opts.pinned });
        return { id: exact.id, deduplicated: true, merged: false };
    }
    if (embedding && model) {
        const near = memories.nearest(embedding, untrusted, model);
        if (near && near.similarity >= dedupeSimilarity()) {
            memories.update(near.memory.id, {
                content, embedding, embeddingModel: model,
                importance: Math.max(near.memory.importance, opts.importance ?? 0),
                pinned: near.memory.pinned || !!opts.pinned,
                tags: [...new Set([...near.memory.tags, ...(opts.tags ?? [])])],
            });
            Log.info("Memory merged into near-duplicate", { id: near.memory.id, similarity: near.similarity });
            return { id: near.memory.id, deduplicated: true, merged: true };
        }
    }
    const rec = memories.insert({
        content, type, untrusted, source: untrusted ? origin?.source ?? null : null,
        importance: opts.importance, pinned: opts.pinned, tags: opts.tags,
        embedding, embeddingModel: model,
    });
    memories.evictOverflow(maxEntries());
    return { id: rec.id, deduplicated: false, merged: false };
}

export async function addMemory(content: string, type: "fact" | "note" = "fact", origin?: MemoryOrigin, opts: AddMemoryOptions = {}): Promise<string> {
    return (await addMemoryDetailed(content, type, origin, opts)).id;
}

/**
 * Hybrid recall (FTS5 keyword + embedding similarity, weighted by recency,
 * importance and usage). `minScore` is the minimum cosine similarity for a
 * purely semantic hit; keyword matches are returned regardless.
 * `trustedOnly` skips entries stored from tainted conversations (prompt auto-loading includes them, quoted as untrusted notes).
 */
export async function searchMemory(query: string, k = 5, minScore = 0.35, opts: { trustedOnly?: boolean } = {}): Promise<MemorySearchResult[]> {
    const { memories } = repos();
    if (memories.count() === 0) return [];
    const queryEmbedding = await embed(query);
    const hits = memories.searchHybrid(query, queryEmbedding?.vector ?? null, { limit: k, minScore, trustedOnly: opts.trustedOnly, embeddingModel: queryEmbedding?.model });
    memories.markAccessed(hits.map(h => h.memory.id));
    return hits.map(h => toResult(h.memory, h.score));
}

export function memoryCount(): number {
    return repos().memories.count();
}

export function listMemories(limit = 50): Array<{ id: string; content: string; type: string; createdAt: number; untrusted?: true; pinned?: true }> {
    return repos().memories.list({ limit }).map(m => ({
        id: m.id, content: m.content, type: m.type, createdAt: m.createdAt,
        ...(m.untrusted ? { untrusted: true as const } : {}),
        ...(m.pinned ? { pinned: true as const } : {}),
    }));
}

export function deleteMemory(id: string): Promise<boolean> {
    return Promise.resolve(repos().memories.delete(id));
}

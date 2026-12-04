import { createHash } from "crypto";
import type { DatabaseSync } from "node:sqlite";

export type Row = Record<string, any>;

export function toBlob(vec: ArrayLike<number>): Buffer {
    const f = Float32Array.from(vec as ArrayLike<number>);
    return Buffer.from(f.buffer, f.byteOffset, f.byteLength);
}

export function fromBlob(buf: Uint8Array): Float32Array {
    // Copy: the blob's backing store may not be 4-byte aligned.
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
    let dot = 0, na = 0, nb = 0;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) dot += a[i] * b[i];
    for (let i = 0; i < a.length; i++) na += a[i] * a[i];
    for (let i = 0; i < b.length; i++) nb += b[i] * b[i];
    if (na === 0 || nb === 0) return 0;
    return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function contentHash(text: string): string {
    return createHash("sha256").update(text.toLowerCase().replace(/\s+/g, " ").trim()).digest("hex");
}

const STOPWORDS = new Set(["is", "am", "at", "of", "in", "on", "to", "an", "or", "it", "be", "as", "by", "do", "my", "me", "we", "so", "if", "the", "and", "for", "are", "was", "were", "you", "your", "what", "when", "where", "who", "how", "did", "does", "this", "that", "with", "from", "about", "have", "has", "had", "not", "but", "can", "his", "her", "its", "our", "their", "them", "they", "she", "him"]);

/** Lowercased word tokens (≥2 chars, no stopwords) usable for FTS5 and coverage checks. */
export function queryTokens(query: string): string[] {
    const tokens = query.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]+/gu) ?? [];
    const kept = tokens.filter(t => t.length >= 2 && !STOPWORDS.has(t));
    return [...new Set(kept.length ? kept : tokens)].slice(0, 16);
}

/** Builds a safe FTS5 MATCH expression (every token quoted, OR-joined); null if nothing searchable. */
export function ftsQuery(query: string): string | null {
    const tokens = queryTokens(query);
    if (tokens.length === 0) return null;
    return tokens.map(t => `"${t.replace(/"/g, '""')}"`).join(" OR ");
}

export function parseJson<T>(raw: unknown, fallback: T): T {
    if (typeof raw !== "string" || !raw) return fallback;
    try { return JSON.parse(raw) as T; } catch { return fallback; }
}

/** Runs `fn` in a transaction (rolls back on throw). Nested calls join the outer transaction. */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
    if (db.isTransaction) return fn();
    db.exec("BEGIN IMMEDIATE");
    try {
        const out = fn();
        db.exec("COMMIT");
        return out;
    } catch (err) {
        db.exec("ROLLBACK");
        throw err;
    }
}

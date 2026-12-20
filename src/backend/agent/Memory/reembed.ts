import Log from "../../Log";
import llmClient from "../../ai/LLMClient";
import { repos, type Repositories } from "../../db/repositories";
import { transaction } from "../../db/util";
import type { ProviderRegistry } from "../../ai/providers/registry";

export interface Embedder {
    modelId(): string;
    providerModel(): string;
    embed(texts: string[]): Promise<number[][]>;
}

export interface ReembedProgress {
    model: string;
    embedded: number;
    failed: number;
    remaining: number;
    total: number;
}

export interface ReembedOptions {
    batchSize?: number;
    delayMs?: number;
    maxBatches?: number;
    sleep?: (ms: number) => Promise<void>;
    onProgress?: (p: ReembedProgress) => void;
    signal?: AbortSignal;
    repositories?: Repositories;
}

export interface ReembedResult extends ReembedProgress {
    skipped?: "no-embedding-role";
    error?: string;
    aborted?: boolean;
}

const MAX_CONSECUTIVE_FAILURES = 3;

function envInt(name: string, fallback: number, min: number): number {
    const n = parseInt(process.env[name] || "", 10);
    return Number.isFinite(n) && n >= min ? n : fallback;
}

export function reembedDefaults(): { batchSize: number; delayMs: number } {
    return { batchSize: Math.min(256, envInt("JARVIS_REEMBED_BATCH", 16, 1)), delayMs: envInt("JARVIS_REEMBED_DELAY_MS", 500, 0) };
}

export function llmEmbedder(): Embedder {
    return {
        modelId: () => llmClient.getEmbeddingId(),
        providerModel: () => llmClient.getEmbeddingModel(),
        embed: texts => llmClient.embed(texts),
    };
}

export function registryEmbedder(registry: ProviderRegistry): Embedder {
    const target = () => {
        const ref = registry.config.roles.embedding;
        return ref ? registry.resolve(ref) : null;
    };
    return {
        modelId: () => target()?.ref ?? "",
        providerModel: () => target()?.model ?? "",
        embed: texts => {
            const t = target();
            if (!t) throw new Error("No embedding role configured");
            return t.adapter.embed(texts, t.model);
        },
    };
}

export function adoptLegacyEmbeddings(embedder: Embedder, repositories: Repositories = repos()): number {
    const model = embedder.modelId();
    if (!model) return 0;
    const adopted = repositories.memories.adoptLegacyEmbeddings(embedder.providerModel(), model);
    if (adopted > 0) Log.info("Adopted existing embeddings for the current embedding model", { model, adopted });
    return adopted;
}

export function pendingEmbeddings(embedder: Embedder, repositories: Repositories = repos()): number {
    const model = embedder.modelId();
    return model ? repositories.memories.countNeedingEmbedding(model) : 0;
}

export async function reembedMemories(embedder: Embedder, opts: ReembedOptions = {}): Promise<ReembedResult> {
    const model = embedder.modelId();
    const repositories = opts.repositories ?? repos();
    const { memories } = repositories;
    const defaults = reembedDefaults();
    const batchSize = opts.batchSize ?? defaults.batchSize;
    const delayMs = opts.delayMs ?? defaults.delayMs;
    const sleep = opts.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)));
    if (!model) return { model: "", embedded: 0, failed: 0, remaining: 0, total: 0, skipped: "no-embedding-role" };

    adoptLegacyEmbeddings(embedder, repositories);
    const total = memories.countNeedingEmbedding(model);
    const state: ReembedResult = { model, embedded: 0, failed: 0, remaining: total, total };
    let cursor = 0;
    let batches = 0;
    let consecutive = 0;
    const report = () => { state.remaining = Math.max(0, state.total - state.embedded - state.failed); opts.onProgress?.({ ...state }); };

    while (state.remaining > 0) {
        if (opts.signal?.aborted) { state.aborted = true; break; }
        if (opts.maxBatches !== undefined && batches >= opts.maxBatches) break;
        const batch = memories.listNeedingEmbedding(model, batchSize, cursor);
        if (batch.length === 0) break;
        batches++;
        cursor = batch[batch.length - 1].seq;
        try {
            const vectors = await embedder.embed(batch.map(b => b.content));
            if (embedder.modelId() !== model) { state.error = "embedding model changed during re-embed"; break; }
            if (vectors.length !== batch.length) throw new Error("provider returned a different number of vectors than requested");
            transaction(repositories.db, () => { batch.forEach((b, i) => memories.setEmbedding(b.id, vectors[i], model)); });
            state.embedded += batch.length;
            consecutive = 0;
        } catch (err: any) {
            let batchFailed = 0;
            for (const item of batch) {
                try {
                    const [vec] = await embedder.embed([item.content]);
                    if (embedder.modelId() !== model) { state.error = "embedding model changed during re-embed"; break; }
                    memories.setEmbedding(item.id, vec, model);
                    state.embedded++;
                    consecutive = 0;
                } catch {
                    state.failed++;
                    batchFailed++;
                    consecutive++;
                    if (consecutive >= MAX_CONSECUTIVE_FAILURES) break;
                }
            }
            if (state.error) break;
            if (consecutive >= MAX_CONSECUTIVE_FAILURES) { state.error = String(err?.message ?? err); break; }
            if (batchFailed === 0) consecutive = 0;
        }
        report();
        if (state.remaining > 0 && delayMs > 0) await sleep(delayMs);
    }
    state.remaining = Math.max(0, state.total - state.embedded - state.failed);
    return state;
}

export class ReembedWorker {
    private running: Promise<void> | null = null;
    private again = false;

    constructor(private embedder: () => Embedder = llmEmbedder, private opts: ReembedOptions = {}) {}

    isRunning(): boolean {
        return this.running !== null;
    }

    trigger(reason: string): Promise<void> {
        if (this.running) {
            this.again = true;
            return this.running;
        }
        this.running = this.loop(reason).finally(() => { this.running = null; });
        return this.running;
    }

    private async loop(reason: string): Promise<void> {
        do {
            this.again = false;
            const embedder = this.embedder();
            let pending = 0;
            try {
                adoptLegacyEmbeddings(embedder, this.opts.repositories);
                pending = pendingEmbeddings(embedder, this.opts.repositories);
            } catch (err: any) { Log.warn("Re-embed check failed", { error: err.message }); return; }
            if (pending === 0) return;
            Log.info("Re-embedding memories", { reason, model: embedder.modelId(), pending });
            try {
                const result = await reembedMemories(embedder, {
                    ...this.opts,
                    onProgress: p => Log.info("Re-embed progress", { model: p.model, embedded: p.embedded, failed: p.failed, remaining: p.remaining, total: p.total }),
                });
                if (result.error) Log.warn("Re-embed stopped; it resumes on the next start or embedding change", { model: result.model, error: result.error, remaining: result.remaining });
                else Log.info("Re-embed finished", { model: result.model, embedded: result.embedded, failed: result.failed });
            } catch (err: any) {
                Log.warn("Re-embed failed", { error: err.message });
            }
        } while (this.again);
    }
}

export const memoryReembedder = new ReembedWorker();

export function warnIfNoEmbeddingRole(): boolean {
    if (llmClient.getEmbeddingId()) return false;
    Log.warn("No embedding role is set: memory recall is keyword-only. Set one with `jarvis models roles --embedding <provider/model>`.");
    return true;
}

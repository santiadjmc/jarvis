import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS, currentVersion, runMigrations } from "../db/migrations";
import { openDatabase } from "../db/connection";
import { createRepositories, repos } from "../db/repositories";
import { ReembedWorker, reembedMemories, type Embedder } from "../agent/Memory/reembed";
import { addMemory, searchMemory } from "../agent/Memory/memoryStore";
import llmClient from "../ai/LLMClient";

const setup = () => {
    const repositories = createRepositories(openDatabase(":memory:"));
    return { repositories, memories: repositories.memories };
};

interface FakeState { id: string; fail?: (texts: string[]) => boolean; calls: string[][] }

function fakeEmbedder(state: FakeState): Embedder {
    return {
        modelId: () => state.id,
        providerModel: () => state.id.split("/").slice(1).join("/"),
        embed: async texts => {
            state.calls.push(texts);
            if (state.fail?.(texts)) throw new Error("boom");
            return texts.map(t => [t.length, 1]);
        },
    };
}

test("recall only compares vectors from the current embedding model", () => {
    const { memories } = setup();
    memories.insert({ content: "alpha beta", embedding: [1, 0], embeddingModel: "p/old" });
    const current = memories.insert({ content: "gamma delta", embedding: [1, 0], embeddingModel: "p/new" });
    const hits = memories.searchHybrid("zzzz", [1, 0], { minScore: 0.1, embeddingModel: "p/new" });
    assert.deepEqual(hits.map(h => h.memory.id), [current.id]);
    assert.equal(memories.nearest([1, 0], false, "p/other"), null);
    assert.equal(memories.nearest([1, 0], false, "p/new")!.memory.id, current.id);
    assert.equal(memories.searchHybrid("zzzz", [1, 0], { minScore: 0.1 }).length, 0);
});

test("reembed fills every memory missing a vector for the current model and is resumable", async () => {
    const { repositories, memories } = setup();
    for (let i = 0; i < 5; i++) memories.insert({ content: `memory ${i}`, embedding: [1, 1], embeddingModel: "p/old" });
    memories.insert({ content: "never embedded" });
    const embedder = fakeEmbedder({ id: "p/new", calls: [] });
    const first = await reembedMemories(embedder, { repositories, batchSize: 2, delayMs: 0, maxBatches: 1 });
    assert.equal(first.embedded, 2);
    assert.equal(first.remaining, 4);
    const resumed = await reembedMemories(embedder, { repositories, batchSize: 2, delayMs: 0 });
    assert.equal(resumed.total, 4);
    assert.equal(resumed.embedded, 4);
    assert.equal(memories.countNeedingEmbedding("p/new"), 0);
    assert.deepEqual(memories.embeddingModels(), [{ model: "p/new", count: 6 }]);
    assert.equal((await reembedMemories(embedder, { repositories, delayMs: 0 })).total, 0);
});

test("reembed pauses between batches and reports progress", async () => {
    const { repositories, memories } = setup();
    for (let i = 0; i < 5; i++) memories.insert({ content: `m${i}` });
    const sleeps: number[] = [];
    const progress: number[] = [];
    const r = await reembedMemories(fakeEmbedder({ id: "p/new", calls: [] }), {
        repositories, batchSize: 2, delayMs: 250,
        sleep: async ms => { sleeps.push(ms); },
        onProgress: p => progress.push(p.remaining),
    });
    assert.equal(r.embedded, 5);
    assert.deepEqual(sleeps, [250, 250]);
    assert.deepEqual(progress.slice(0, 3), [3, 1, 0]);
});

test("a poisoned item is skipped and a provider outage stops the run for later", async () => {
    const poisoned = setup();
    for (const c of ["ok one", "poison", "ok two"]) poisoned.memories.insert({ content: c });
    const r = await reembedMemories(fakeEmbedder({ id: "p/new", calls: [], fail: t => t.includes("poison") }), { repositories: poisoned.repositories, batchSize: 10, delayMs: 0 });
    assert.equal(r.embedded, 2);
    assert.equal(r.failed, 1);
    assert.equal(r.error, undefined);
    assert.equal(poisoned.memories.countNeedingEmbedding("p/new"), 1);

    const down = setup();
    for (let i = 0; i < 6; i++) down.memories.insert({ content: `x${i}` });
    const outage = await reembedMemories(fakeEmbedder({ id: "p/new", calls: [], fail: () => true }), { repositories: down.repositories, batchSize: 2, delayMs: 0 });
    assert.ok(outage.error);
    assert.equal(outage.embedded, 0);
    assert.ok(down.memories.countNeedingEmbedding("p/new") > 0);
});

test("reembed does nothing and says so without an embedding role", async () => {
    const { repositories } = setup();
    const r = await reembedMemories(fakeEmbedder({ id: "", calls: [] }), { repositories, delayMs: 0 });
    assert.equal(r.skipped, "no-embedding-role");
});

test("switching the embedding model mid-run discards the stale batch", async () => {
    const { repositories, memories } = setup();
    const rec = memories.insert({ content: "one" });
    const state: FakeState = { id: "p/a", calls: [] };
    const embedder = fakeEmbedder(state);
    const inner = embedder.embed;
    embedder.embed = async t => { const v = await inner(t); state.id = "p/b"; return v; };
    const r = await reembedMemories(embedder, { repositories, delayMs: 0 });
    assert.match(r.error!, /changed/);
    assert.equal(memories.getEmbedding(rec.id), null);
});

test("legacy embeddings stamped with the bare model name are adopted, others are re-embedded", async () => {
    const { repositories, memories } = setup();
    const keep = memories.insert({ content: "legacy", embedding: [1, 2], embeddingModel: "nomic-embed-text" });
    const other = memories.insert({ content: "json", embedding: [3, 4], embeddingModel: "legacy-json" });
    const r = await reembedMemories(fakeEmbedder({ id: "default/nomic-embed-text", calls: [] }), { repositories, delayMs: 0 });
    assert.equal(r.embedded, 1);
    assert.equal(memories.getEmbedding(keep.id)!.model, "default/nomic-embed-text");
    assert.deepEqual(Array.from(memories.getEmbedding(keep.id)!.vector), [1, 2]);
    assert.notDeepEqual(Array.from(memories.getEmbedding(other.id)!.vector), [3, 4]);
});

test("the worker coalesces triggers and runs again when the model changes during a run", async () => {
    const { repositories, memories } = setup();
    for (let i = 0; i < 3; i++) memories.insert({ content: `w${i}` });
    const state: FakeState = { id: "p/a", calls: [] };
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const base = fakeEmbedder(state);
    const gated: Embedder = { ...base, embed: async t => { await gate; return base.embed(t); } };
    const worker = new ReembedWorker(() => gated, { repositories, batchSize: 10, delayMs: 0 });
    const first = worker.trigger("startup");
    assert.equal(worker.isRunning(), true);
    assert.equal(worker.trigger("again"), first);
    release();
    await first;
    assert.equal(worker.isRunning(), false);
    assert.equal(memories.countNeedingEmbedding("p/a"), 0);
    state.id = "p/b";
    await worker.trigger("role-change");
    assert.equal(memories.countNeedingEmbedding("p/b"), 0);
    assert.deepEqual(memories.embeddingModels(), [{ model: "p/b", count: 3 }]);
});

test("memoryStore stores the embedding model id and never recalls across models", async () => {
    const original = { id: llmClient.getEmbeddingId, single: llmClient.embedSingle };
    let id = "p/one";
    (llmClient as any).getEmbeddingId = () => id;
    (llmClient as any).embedSingle = async (t: string) => (t.includes("cat") ? [1, 0] : [0, 1]);
    try {
        const a = await addMemory("the cat sleeps");
        assert.equal(repos().memories.getEmbedding(a)!.model, "p/one");
        assert.equal((await searchMemory("cat", 3, 0.5)).some(h => h.id === a), true);
        id = "p/two";
        assert.equal((await searchMemory("zzz", 3, 0.5)).some(h => h.id === a), false);
        id = "";
        const b = await addMemory("plain note without vectors");
        assert.equal(repos().memories.getEmbedding(b), null);
    } finally {
        (llmClient as any).getEmbeddingId = original.id;
        (llmClient as any).embedSingle = original.single;
    }
});

test("migration 7 upgrades a v6 database without touching stored vectors", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db, MIGRATIONS.filter(m => m.version <= 6));
    assert.equal(currentVersion(db), 6);
    db.prepare("INSERT INTO memories (id, content, content_hash, type, created_at, updated_at) VALUES ('m', 'c', 'h', 'fact', 1, 1)").run();
    db.prepare("INSERT INTO memory_embeddings (memory_id, model, dim, vector) VALUES ('m', 'nomic-embed-text', 2, ?)").run(Buffer.from(new Float32Array([1, 2]).buffer));
    assert.deepEqual(runMigrations(db, MIGRATIONS.filter(m => m.version <= 7)), [7]);
    assert.equal(currentVersion(db), 7);
    assert.equal((db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_memory_embeddings_model'").all() as unknown[]).length, 1);
    const row = db.prepare("SELECT model, dim FROM memory_embeddings WHERE memory_id = 'm'").get() as { model: string; dim: number };
    assert.deepEqual({ model: row.model, dim: row.dim }, { model: "nomic-embed-text", dim: 2 });
});

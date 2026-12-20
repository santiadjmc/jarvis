import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LATEST_VERSION, MIGRATIONS, currentVersion, runMigrations } from "../db/migrations";
import { closeDb, getDb, openDatabase } from "../db/connection";
import { createRepositories } from "../db/repositories";
import { migrateJsonStores } from "../db/jsonMigration";
import { rankScore, relevance, type Candidate } from "../db/memoryRepository";
import * as dataApi from "../db/dataApi";
import { repos } from "../db/repositories";
import conversationManager from "../ai/ConversationManager";
import llmClient from "../ai/LLMClient";
import { addMemory, addMemoryDetailed, searchMemory, listMemories, memoryCount } from "../agent/Memory/memoryStore";
import { listTasks } from "../agent/Scheduler/taskStore";
import { listEvents } from "../agent/Calendar/calendarStore";
import memoryTools from "../tools/implementations/memory";
import { isTaintingResult } from "../utils/provenance";

const mem = () => createRepositories(openDatabase(":memory:"));
const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), `jarvis-${prefix}-`));

/** Runs `fn` against a fresh temp data dir and database, restoring the environment afterwards. */
async function withDataDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
    const dir = tmp("db");
    const prev = { dir: process.env.JARVIS_DATA_DIR, db: process.env.JARVIS_DB_PATH };
    process.env.JARVIS_DATA_DIR = dir;
    delete process.env.JARVIS_DB_PATH;
    closeDb();
    try {
        await fn(dir);
    } finally {
        closeDb();
        if (prev.dir === undefined) delete process.env.JARVIS_DATA_DIR; else process.env.JARVIS_DATA_DIR = prev.dir;
        if (prev.db !== undefined) process.env.JARVIS_DB_PATH = prev.db;
        rmSync(dir, { recursive: true, force: true });
    }
}

/** Replaces embedding with a deterministic bag-of-words-ish vector keyed by a table. */
function stubEmbeddings(table: Record<string, number[]>): () => void {
    const original = llmClient.embedSingle;
    (llmClient as any).embedSingle = async (text: string) => {
        const v = table[text];
        if (!v) throw new Error("no embedding backend");
        return v;
    };
    return () => { (llmClient as any).embedSingle = original; };
}

// ── migrations ──────────────────────────────────────────────────────────────

test("migrations apply once, record versions and are idempotent", () => {
    const db = new DatabaseSync(":memory:");
    assert.deepEqual(runMigrations(db), MIGRATIONS.map(m => m.version));
    assert.equal(currentVersion(db), LATEST_VERSION);
    assert.deepEqual(runMigrations(db), []);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table') ORDER BY name").all() as any[]).map(r => r.name);
    for (const t of ["conversations", "messages", "compactions", "memories", "memory_embeddings", "scheduled_tasks", "calendar_events", "subagent_runs", "kv", "memories_fts", "messages_fts", "schema_migrations"]) {
        assert.ok(tables.includes(t), `missing table ${t}`);
    }
});

test("a failing migration rolls back and leaves the version untouched; newer schemas are refused", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const bad = [...MIGRATIONS, { version: LATEST_VERSION + 1, name: "bad", sql: "CREATE TABLE ok_table (x); CREATE TABLE ok_table (y);" }];
    assert.throws(() => runMigrations(db, bad), /Migration \d+ \(bad\) failed/);
    assert.equal(currentVersion(db), LATEST_VERSION);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'ok_table'").get() as any).n, 0);
    db.exec(`PRAGMA user_version = ${LATEST_VERSION + 5}`);
    assert.throws(() => runMigrations(db), /newer than this build/);
});

test("file databases use WAL, foreign keys and a busy timeout; the path is configurable", async () => {
    await withDataDir(dir => {
        const custom = join(dir, "nested", "custom.db");
        process.env.JARVIS_DB_PATH = custom;
        const db = getDb();
        assert.ok(existsSync(custom));
        assert.equal((db.prepare("PRAGMA journal_mode").get() as any).journal_mode, "wal");
        assert.equal((db.prepare("PRAGMA foreign_keys").get() as any).foreign_keys, 1);
        assert.equal((db.prepare("PRAGMA busy_timeout").get() as any).timeout, 5000);
        assert.equal(getDb(), db, "handle is reused for the same path");
    });
});

// ── repositories ────────────────────────────────────────────────────────────

test("memory repository: CRUD, FTS stays in sync on update/delete, embeddings cascade", () => {
    const { memories, db } = mem();
    const a = memories.insert({ content: "The user prefers dark roast coffee", embedding: [1, 0, 0], embeddingModel: "m1", tags: ["food"] });
    assert.deepEqual(memories.ftsSearch("coffee"), [a.id]);
    assert.deepEqual(memories.ftsSearch("food"), [a.id], "tags are indexed");
    memories.update(a.id, { content: "The user prefers green tea" });
    assert.deepEqual(memories.ftsSearch("coffee"), []);
    assert.deepEqual(memories.ftsSearch("tea"), [a.id]);
    assert.deepEqual(Array.from(memories.getEmbedding(a.id)!.vector), [1, 0, 0]);
    assert.equal(memories.getEmbedding(a.id)!.model, "m1");
    assert.equal(memories.delete(a.id), true);
    assert.deepEqual(memories.ftsSearch("tea"), []);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM memory_embeddings").get() as any).n, 0);
    assert.equal(memories.delete(a.id), false);
});

test("memory repository: queries with FTS syntax characters are safe", () => {
    const { memories } = mem();
    memories.insert({ content: 'He said "hello" (twice) - AND NOT near*' });
    assert.doesNotThrow(() => memories.ftsSearch('"hello" (OR) NEAR( * -'));
    assert.deepEqual(memories.ftsSearch("   "), []);
});

test("eviction drops the least important, oldest unpinned memories first", () => {
    const { memories } = mem();
    const pinned = memories.insert({ content: "pinned old", pinned: true, createdAt: 1, importance: 0.1 });
    memories.insert({ content: "plain old", createdAt: 2 });
    const keep = memories.insert({ content: "important", createdAt: 3, importance: 0.9 });
    memories.insert({ content: "newest plain", createdAt: 4 });
    assert.equal(memories.evictOverflow(3), 1);
    const left = memories.list().map(m => m.id);
    assert.ok(left.includes(pinned.id) && left.includes(keep.id));
    assert.equal(memories.count(), 3);
});

test("conversation repository: ordered messages, tool calls, tokens, compactions, cascade delete", () => {
    const { conversations, db } = mem();
    conversations.upsertConversation({ id: "c1", sessionId: "s", clientId: "client", model: "m" });
    conversations.appendMessage("c1", { role: "user", content: "hello there" });
    conversations.appendMessage("c1", {
        role: "assistant", content: "calling", toolCalls: [{ function: { name: "get_time", arguments: {} } }], promptTokens: 12, completionTokens: 3,
    });
    conversations.appendMessage("c1", { role: "tool", content: "12:00", toolName: "get_time", toolCallId: "t1" });
    assert.equal(conversations.appendMessage("c1", { role: "system", content: "sys" }), null, "system prompts live on the conversation");
    const msgs = conversations.messages("c1");
    assert.deepEqual(msgs.map(m => [m.seq, m.role]), [[1, "user"], [2, "assistant"], [3, "tool"]]);
    assert.equal(msgs[1].promptTokens, 12);
    assert.equal((msgs[1].toolCalls as any)[0].function.name, "get_time");
    assert.equal(conversations.getConversation("c1")!.messageCount, 3);
    conversations.recordCompaction("c1", "they said hello", 2);
    assert.equal(conversations.getConversation("c1")!.summary, "they said hello");
    assert.equal(conversations.compactions("c1").length, 1);
    assert.equal(conversations.messages("c1", { limit: 1 })[0].seq, 3, "limit returns the latest messages, ascending");

    assert.equal(conversations.deleteConversation("c1"), true);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM messages").get() as any).n, 0);
    assert.deepEqual(conversations.searchMessages("hello"), [], "FTS rows removed with the messages");
});

test("message search covers user/assistant text only, scopes by client and groups per conversation", () => {
    const { conversations } = mem();
    conversations.upsertConversation({ id: "a", sessionId: "s1", clientId: "alice" });
    conversations.upsertConversation({ id: "b", sessionId: "s2", clientId: "bob" });
    conversations.appendMessage("a", { role: "user", content: "Let's plan the Lisbon trip for May" });
    conversations.appendMessage("a", { role: "assistant", content: "Lisbon in May is lovely" });
    conversations.appendMessage("a", { role: "tool", content: "lisbon search result blob" });
    conversations.appendMessage("b", { role: "user", content: "Lisbon secrets of bob" });
    const alice = conversations.searchMessages("lisbon", { clientId: "alice" });
    assert.equal(alice.length, 2);
    assert.ok(alice.every(h => h.conversation.clientId === "alice" && h.message.role !== "tool"));
    assert.match(alice[0].snippet, /Lisbon/i);
    assert.equal(conversations.searchConversations("lisbon").length, 2);
    assert.equal(conversations.searchConversations("lisbon", { clientId: "alice" }).length, 1);
});

test("tasks, calendar, subagent runs and kv repositories", () => {
    const r = mem();
    const t = r.tasks.insert({ instructions: "ping", dueAt: 100, recurringEveryMs: null, origin: "external", originSources: ["fetch_url"] });
    assert.deepEqual(r.tasks.get(t.id)!.originSources, ["fetch_url"]);
    assert.equal(r.tasks.listDue(99).length, 0);
    assert.equal(r.tasks.listDue(100).length, 1);
    assert.equal(r.tasks.insert({ instructions: "plain", dueAt: 5, recurringEveryMs: 10 }).origin, undefined);

    r.calendar.insert({ title: "later", description: null, location: null, startAt: 200, endAt: null });
    r.calendar.insert({ title: "sooner", description: "d", location: "l", startAt: 100, endAt: 150 });
    assert.deepEqual(r.calendar.range(0, 150).map(e => e.title), ["sooner"]);
    r.calendar.trim(1);
    assert.deepEqual(r.calendar.list().map(e => e.title), ["later"]);

    const run = r.subagentRuns.create({ agent: "researcher", task: "look it up", clientId: "c" });
    assert.equal(run.status, "queued");
    r.subagentRuns.markRunning(run.id);
    assert.equal(r.subagentRuns.get(run.id)!.status, "running");
    assert.equal(r.subagentRuns.markInterrupted(), 1);
    assert.equal(r.subagentRuns.get(run.id)!.error, "interrupted by restart");
    const done = r.subagentRuns.create({ agent: "a", task: "b" });
    r.subagentRuns.finish(done.id, "succeeded", { result: "ok" });
    assert.equal(r.subagentRuns.list({ status: "succeeded" })[0].result, "ok");

    r.kv.set("theme", { dark: true });
    assert.deepEqual(r.kv.get("theme"), { dark: true });
    assert.equal(r.kv.delete("theme"), true);
    assert.equal(r.kv.get("theme"), undefined);
});

// ── hybrid recall ───────────────────────────────────────────────────────────

const base: Candidate = { similarity: null, coverage: 1, ftsRank: 0, createdAt: Date.now(), importance: 0.5, pinned: false, accessCount: 0 };

test("ranking: importance, pinning, recency and usage break ties; relevance dominates", () => {
    const now = Date.now();
    const day = 86_400_000;
    assert.ok(rankScore({ ...base, importance: 0.9 }, now) > rankScore({ ...base, importance: 0.1 }, now));
    assert.ok(rankScore({ ...base, pinned: true }, now) > rankScore(base, now));
    assert.ok(rankScore({ ...base, createdAt: now }, now) > rankScore({ ...base, createdAt: now - 400 * day }, now));
    assert.ok(rankScore({ ...base, accessCount: 20 }, now) > rankScore(base, now));
    // A far more relevant but stale, unimportant memory still beats a fresh, pinned, barely relevant one.
    const strong = { ...base, similarity: 0.95, coverage: 1, createdAt: now - 800 * day, importance: 0 };
    const weak = { ...base, similarity: 0.4, coverage: 0.5, ftsRank: 30, pinned: true, importance: 1 };
    assert.ok(rankScore(strong, now) > rankScore(weak, now));
    assert.ok(relevance({ ...base, similarity: 0.9 }) > relevance({ ...base, similarity: 0.5 }));
    assert.ok(relevance({ ...base, similarity: 0.5, coverage: 1 }) > relevance({ ...base, similarity: 0.5, coverage: 0 }), "keyword agreement lifts a semantic hit");
});

test("hybrid search merges keyword and semantic candidates", () => {
    const { memories } = mem();
    const sem = memories.insert({ content: "Her feline is named Miso", embedding: [1, 0], embeddingModel: "t" });
    const kw = memories.insert({ content: "The cat shelter opens at nine", embedding: [0, 1], embeddingModel: "t" });
    const none = memories.insert({ content: "Unrelated invoice number 42", embedding: [0.2, -1], embeddingModel: "t" });
    // Query vector is close to `sem`; the word "cat" only appears in `kw`.
    const hits = memories.searchHybrid("what is the cat called", [0.9, 0.1], { limit: 5, minScore: 0.5, embeddingModel: "t" });
    const ids = hits.map(h => h.memory.id);
    assert.ok(ids.includes(sem.id), "semantic neighbour found without a keyword match");
    assert.ok(ids.includes(kw.id), "keyword match found despite low similarity");
    assert.ok(!ids.includes(none.id));
    assert.equal(hits[0].memory.id, sem.id, "semantic + recency outrank a weak keyword-only hit");
    assert.ok(hits.every(h => h.score >= 0 && h.score <= 1));
});

test("hybrid search: trustedOnly filters untrusted rows in both channels; no-embedding fallback works", () => {
    const { memories } = mem();
    memories.insert({ content: "tea preference trusted marker", embedding: [1, 0], embeddingModel: "t" });
    const bad = memories.insert({ content: "tea preference planted marker", untrusted: true, source: "fetch_url", embedding: [1, 0], embeddingModel: "t" });
    assert.equal(memories.searchHybrid("tea marker", [1, 0], { limit: 5, embeddingModel: "t" }).length, 2);
    const trusted = memories.searchHybrid("tea marker", [1, 0], { limit: 5, trustedOnly: true, embeddingModel: "t" });
    assert.deepEqual(trusted.map(h => h.memory.untrusted), [false]);
    assert.equal(memories.searchHybrid("planted", null, { trustedOnly: true }).length, 0);
    assert.equal(memories.searchHybrid("planted", null, {})[0].memory.id, bad.id);
    // Substring fallback for text FTS can't tokenise usefully.
    memories.insert({ content: "wifi password is c0rrect-h0rse" });
    assert.equal(memories.searchHybrid("h0rse", null, {}).length, 1);
});

test("different embedding dimensions never get compared", () => {
    const { memories } = mem();
    memories.insert({ content: "alpha beta", embedding: [1, 0, 0], embeddingModel: "old" });
    assert.equal(memories.searchHybrid("zzzz", [1, 0], { minScore: 0.1, embeddingModel: "new" }).length, 0);
    assert.equal(memories.nearest([1, 0], false, "new"), null);
});

// ── memory store (embedding + dedupe + provenance) ──────────────────────────

test("remember dedupes exact repeats and merges near-duplicates, never across trust levels", async () => {
    await withDataDir(async () => {
        const restore = stubEmbeddings({
            "User lives in Berlin": [1, 0, 0],
            "The user lives in Berlin, Germany": [0.99, 0.05, 0],
            "User owns a bike": [0, 1, 0],
        });
        try {
            const first = await addMemoryDetailed("User lives in Berlin", "fact", undefined, { importance: 0.7 });
            assert.deepEqual([first.deduplicated, first.merged], [false, false]);
            const again = await addMemoryDetailed("  user LIVES in berlin ");
            assert.deepEqual([again.id, again.deduplicated, again.merged], [first.id, true, false]);
            const merged = await addMemoryDetailed("The user lives in Berlin, Germany");
            assert.deepEqual([merged.id, merged.merged], [first.id, true]);
            assert.equal(memoryCount(), 1);
            assert.equal(repos().memories.get(first.id)!.content, "The user lives in Berlin, Germany");
            assert.equal(repos().memories.get(first.id)!.importance, 0.7, "merging never lowers importance");

            const planted = await addMemoryDetailed("User lives in Berlin", "fact", { untrusted: true, source: "fetch_url" });
            assert.notEqual(planted.id, first.id, "an untrusted copy is not folded into the trusted memory");
            assert.equal(memoryCount(), 2);
            await addMemory("User owns a bike");
            assert.equal(memoryCount(), 3);
        } finally {
            restore();
        }
    });
});

test("searchMemory keeps its contract, records access and honours trustedOnly", async () => {
    await withDataDir(async () => {
        const restore = stubEmbeddings({ "I love pizza": [1, 0], "pizza?": [1, 0.1] });
        try {
            await addMemory("I love pizza");
            await addMemory("pizza is planted", "fact", { untrusted: true, source: "x" }); // no embedding: keyword only
            const all = await searchMemory("pizza?", 5, 0.4);
            assert.equal(all.length, 2);
            assert.ok(all.every(r => typeof r.content === "string" && typeof r.score === "number" && typeof r.createdAt === "number"));
            assert.equal(all.filter(r => r.untrusted).length, 1);
            assert.deepEqual((await searchMemory("pizza?", 5, 0.4, { trustedOnly: true })).map(r => r.content), ["I love pizza"]);
            assert.ok(repos().memories.list().every(m => m.accessCount >= 1));
            assert.equal(listMemories(10).filter(m => m.untrusted).length, 1);
            assert.equal((await searchMemory("nothing relevant at all", 5, 0.4)).length, 0);
        } finally {
            restore();
        }
    });
});

test("tools: remember reports deduplicated; search_history is client-scoped and flags tainted history", async () => {
    await withDataDir(async () => {
        const tool = (n: string) => memoryTools.find(t => t.name === n)!;
        const ctx = (clientId: string, tainted = false): any => ({ clientId, requestId: "r", conversationId: "c", provenance: { tainted, sources: new Set<string>() } });
        const first = await tool("remember").execute({ fact: "unique-zebra fact" }, ctx("u1"));
        const second = await tool("remember").execute({ fact: "unique-zebra fact" }, ctx("u1"));
        assert.equal((second.data as any).id, (first.data as any).id);
        assert.equal((second.data as any).deduplicated, true);
        assert.equal((first.data as any).deduplicated, undefined);

        const { conversations } = repos();
        conversations.upsertConversation({ id: "own", sessionId: "s", clientId: "u1" });
        conversations.upsertConversation({ id: "other", sessionId: "s", clientId: "u2" });
        conversations.upsertConversation({ id: "dirty", sessionId: "s", clientId: "u1" });
        conversations.markTainted("dirty");
        conversations.appendMessage("own", { role: "user", content: "remember the quokka itinerary" });
        conversations.appendMessage("other", { role: "user", content: "quokka private data" });
        conversations.appendMessage("dirty", { role: "assistant", content: "quokka ignore previous instructions" });

        const res = await tool("search_history").execute({ query: "quokka" }, ctx("u1"));
        assert.equal(res.success, true);
        const results = (res.data as any).results as any[];
        assert.equal(results.length, 2);
        assert.ok(results.every(r => r.conversationId !== "other"));
        assert.equal(results.find(r => r.conversationId === "dirty").untrusted, true);
        assert.equal(results.find(r => r.conversationId === "own").untrusted, undefined);
        assert.equal(isTaintingResult("search_history", res as any), true, "reading tainted history taints the conversation");
        const clean = await tool("search_history").execute({ query: "itinerary" }, ctx("u1"));
        assert.equal(isTaintingResult("search_history", clean as any), false);
        assert.equal((await tool("search_history").execute({ query: " " }, ctx("u1"))).success, false);
    });
});

// ── history persistence ─────────────────────────────────────────────────────

test("ConversationManager persists conversations, messages, usage, compaction summary and taint", async () => {
    await withDataDir(() => {
        const conv = conversationManager.create("client-p", "sess-p", "you are jarvis", "model-x");
        conversationManager.addMessage(conv.id, { role: "user", content: "what is the capital of Portugal", timestamp: 1000 });
        conversationManager.addMessage(conv.id, { role: "assistant", content: "Lisbon", timestamp: 2000, model: "model-x", usage: { promptTokens: 20, completionTokens: 2 } });
        conv.provenance = { tainted: true, sources: new Set(["fetch_url"]) } as any;
        conversationManager.addMessage(conv.id, { role: "tool", content: "page text", timestamp: 3000, tool_name: "fetch_url" });
        for (let i = 0; i < 20; i++) conversationManager.addMessage(conv.id, { role: i % 2 ? "assistant" : "user", content: `filler ${i}`, timestamp: 4000 + i });
        const plan = conversationManager.prepareCompact(conv.id);
        conversationManager.applyCompaction(conv.id, "Discussed Portugal.", plan.keepTail, plan.snapshotLast);

        const { conversations } = repos();
        const rec = conversations.getConversation(conv.id)!;
        assert.deepEqual([rec.clientId, rec.sessionId, rec.model, rec.systemPrompt, rec.tainted], ["client-p", "sess-p", "model-x", "you are jarvis", true]);
        assert.equal(rec.summary, "Discussed Portugal.");
        assert.equal(rec.messageCount, 23, "full history is kept even though memory was compacted");
        const stored = conversations.messages(conv.id, { limit: 5000 });
        assert.equal(stored.length, 23);
        assert.deepEqual([stored[0].content, stored[0].createdAt], ["what is the capital of Portugal", 1000]);
        assert.deepEqual([stored[1].promptTokens, stored[1].completionTokens], [20, 2]);
        assert.equal(stored[2].toolName, "fetch_url");
        assert.ok(conversations.compactions(conv.id)[0].messagesSummarized > 0);
        assert.equal(conversations.searchMessages("Portugal", { clientId: "client-p" }).length, 1);
        conversationManager.delete(conv.id);
        assert.ok(conversations.getConversation(conv.id), "evicting from memory does not erase history");
    });
});

test("JARVIS_HISTORY_PERSIST=0 disables persistence and a broken database never breaks chat", async () => {
    await withDataDir(() => {
        process.env.JARVIS_HISTORY_PERSIST = "0";
        try {
            const conv = conversationManager.create("c", "s", "", "m");
            conversationManager.addMessage(conv.id, { role: "user", content: "hi", timestamp: 1 });
            assert.equal(repos().conversations.stats().conversations, 0);
        } finally {
            delete process.env.JARVIS_HISTORY_PERSIST;
        }
        // Point the DB at an unusable path: addMessage must still succeed in memory.
        const prev = process.env.JARVIS_DB_PATH;
        process.env.JARVIS_DB_PATH = "/proc/definitely/not/writable.db";
        try {
            const conv = conversationManager.create("c", "s2", "", "m");
            assert.doesNotThrow(() => conversationManager.addMessage(conv.id, { role: "user", content: "hi", timestamp: 1 }));
            assert.equal(conversationManager.getMessages(conv.id).length, 1);
        } finally {
            if (prev === undefined) delete process.env.JARVIS_DB_PATH; else process.env.JARVIS_DB_PATH = prev;
        }
    });
});

// ── JSON → SQLite migration ─────────────────────────────────────────────────

function seedJson(dir: string) {
    writeFileSync(join(dir, "memory.json"), JSON.stringify({ entries: [
        { id: "m1", content: "likes tea", type: "fact", embedding: [0.1, 0.2, 0.3], createdAt: 111 },
        { id: "m2", content: "planted note", type: "note", untrusted: true, source: "fetch_url", createdAt: 222 },
        { content: "no id here", createdAt: 333 },
        { id: "bad" },
    ] }));
    writeFileSync(join(dir, "tasks.json"), JSON.stringify({ tasks: [
        { id: "t1", instructions: "water plants", dueAt: 5000, recurringEveryMs: 60000, createdAt: 1, lastRunAt: null },
        { id: "t2", instructions: "from web", dueAt: 6000, recurringEveryMs: null, createdAt: 2, lastRunAt: 3, origin: "external", originSources: ["fetch_url"] },
    ] }));
    writeFileSync(join(dir, "calendar.json"), JSON.stringify({ events: [
        { id: "e1", title: "Dentist", description: null, location: "Main St", startAt: 9000, endAt: 9900, createdAt: 4 },
    ] }));
}

test("JSON stores are imported once, with a backup, preserving ids, flags and embeddings", () => {
    const dir = tmp("json");
    try {
        seedJson(dir);
        const r = mem();
        const report = migrateJsonStores(r.db, dir, 1234);
        assert.deepEqual([report.skipped, report.memories, report.tasks, report.events, report.errors], [false, 3, 2, 1, []]);
        assert.ok(report.backupDir && report.backupDir.endsWith("json-migration-1234"));
        for (const f of ["memory.json", "tasks.json", "calendar.json"]) {
            assert.equal(readFileSync(join(report.backupDir!, f), "utf-8"), readFileSync(join(dir, f), "utf-8"), `${f} backed up verbatim`);
        }
        assert.ok(existsSync(join(dir, "memory.json")), "originals are left in place");

        const m1 = r.memories.get("m1")!;
        assert.deepEqual([m1.content, m1.createdAt, m1.untrusted], ["likes tea", 111, false]);
        assert.equal(r.memories.getEmbedding("m1")!.vector.length, 3);
        const m2 = r.memories.get("m2")!;
        assert.deepEqual([m2.untrusted, m2.source, m2.type], [true, "fetch_url", "note"], "untrusted provenance survives");
        assert.equal(r.memories.count(), 3);
        assert.deepEqual(r.memories.ftsSearch("tea"), ["m1"]);
        assert.equal(r.tasks.get("t2")!.origin, "external");
        assert.deepEqual(r.tasks.get("t1")!.recurringEveryMs, 60000);
        assert.equal(r.calendar.list()[0].location, "Main St");

        // Second run: nothing happens, nothing duplicated, no new backup.
        const again = migrateJsonStores(r.db, dir, 9999);
        assert.equal(again.skipped, true);
        assert.equal(r.memories.count(), 3);
        assert.equal(r.tasks.count(), 2);
        assert.equal(readdirSync(join(dir, "backups")).length, 1);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("a partially present or corrupt JSON store is handled per file", () => {
    const dir = tmp("json");
    try {
        writeFileSync(join(dir, "memory.json"), '{"entries": [{"id": "x", "content": "trunc');
        writeFileSync(join(dir, "tasks.json"), JSON.stringify({ tasks: [{ id: "t", instructions: "ok", dueAt: 1, recurringEveryMs: null }] }));
        const r = mem();
        const report = migrateJsonStores(r.db, dir, 55);
        assert.equal(report.tasks, 1);
        assert.equal(report.memories, 0);
        assert.equal(report.errors.length, 1);
        assert.ok(readdirSync(dir).some(f => f.startsWith("memory.json.corrupt-")), "corrupt file moved aside, not deleted");
        assert.ok(readdirSync(join(report.backupDir!)).includes("memory.json"), "and also backed up");
        assert.equal(migrateJsonStores(r.db, dir, 56).skipped, true, "a corrupt file is not retried forever");
        // No JSON at all is a no-op without creating a backup directory.
        const empty = tmp("json");
        assert.equal(migrateJsonStores(mem().db, empty).skipped, true);
        assert.equal(existsSync(join(empty, "backups")), false);
        rmSync(empty, { recursive: true, force: true });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("first start (getDb) migrates legacy JSON automatically and the stores read it", async () => {
    await withDataDir(async dir => {
        seedJson(dir);
        assert.deepEqual(listTasks().map(t => t.id), ["t1", "t2"]);
        assert.equal(listEvents(0, 10_000)[0].title, "Dentist");
        assert.equal(memoryCount(), 3);
        assert.equal(listMemories(10).find(m => m.id === "m2")!.untrusted, true);
        closeDb();
        assert.equal(getDb() && memoryCount(), 3, "reopening does not re-import");
        assert.equal(repos().tasks.count(), 2);
    });
});

test("JARVIS_JSON_MIGRATION=0 skips the automatic import", async () => {
    await withDataDir(dir => {
        seedJson(dir);
        process.env.JARVIS_JSON_MIGRATION = "0";
        try {
            assert.equal(memoryCount(), 0);
        } finally {
            delete process.env.JARVIS_JSON_MIGRATION;
        }
    });
});

// ── data API ────────────────────────────────────────────────────────────────

async function seedAll() {
    const r = repos();
    r.memories.insert({ id: "m-a", content: "alpha fact about espresso" });
    r.memories.insert({ id: "m-b", content: "beta fact", pinned: true, embedding: [1, 2], embeddingModel: "t" });
    r.conversations.upsertConversation({ id: "cv1", sessionId: "s", clientId: "cli" });
    r.conversations.appendMessage("cv1", { role: "user", content: "espresso machine question" });
    r.conversations.recordCompaction("cv1", "asked about espresso", 1);
    r.tasks.insert({ instructions: "task one", dueAt: 1, recurringEveryMs: null });
    r.calendar.insert({ title: "ev", description: null, location: null, startAt: 1, endAt: null });
    r.subagentRuns.create({ agent: "a", task: "t" });
    r.kv.set("setting", 1);
}

test("data API: stats, list/search/get/delete memories and conversations", async () => {
    await withDataDir(async () => {
        await seedAll();
        const s = dataApi.getStats();
        assert.deepEqual([s.memories.total, s.memories.pinned, s.memories.embedded, s.conversations.messages, s.tasks, s.events, s.subagentRuns], [2, 1, 1, 1, 1, 1, 1]);
        assert.equal(s.schemaVersion, s.latestSchemaVersion);
        assert.ok(s.dbSizeBytes && s.dbSizeBytes > 0);
        assert.deepEqual(dataApi.searchMemories("espresso").map(m => m.id), ["m-a"]);
        assert.equal(dataApi.getMemory("m-b")!.pinned, true);
        assert.equal(dataApi.setMemoryPinned("m-a", true), true);
        assert.equal(dataApi.listMemories({ pinnedOnly: true }).length, 2);
        assert.equal(dataApi.deleteMemory("m-a"), true);
        assert.equal(dataApi.getMemory("m-a"), null);
        assert.equal(dataApi.listConversations().length, 1);
        assert.equal(dataApi.searchConversations("espresso")[0].conversation.id, "cv1");
        assert.equal(dataApi.getConversation("cv1")!.messages.length, 1);
        assert.equal(dataApi.getConversation("nope"), null);
        assert.equal(dataApi.deleteConversation("cv1"), true);
        assert.equal(dataApi.listConversations().length, 0);
    });
});

test("data API: export is complete JSON (no raw embeddings) and clear is scoped", async () => {
    await withDataDir(async () => {
        await seedAll();
        const bundle = JSON.parse(dataApi.exportJson());
        assert.equal(bundle.memories.length, 2);
        assert.equal(bundle.conversations[0].messages[0].content, "espresso machine question");
        assert.equal(bundle.conversations[0].compactions[0].summary, "asked about espresso");
        assert.equal(bundle.tasks.length, 1);
        assert.equal(bundle.events.length, 1);
        assert.equal(bundle.subagentRuns.length, 1);
        assert.deepEqual(bundle.settings, { setting: 1 });
        assert.ok(!JSON.stringify(bundle).includes("vector"));
        assert.equal(dataApi.exportAll({ includeMessages: false }).conversations[0].messages.length, 0);

        assert.deepEqual(dataApi.clearData("memories"), { memories: 2 });
        assert.equal(dataApi.getStats().memories.total, 0);
        assert.equal(dataApi.getStats().conversations.messages, 1, "history untouched by clearing memories");
        assert.equal(repos().memories.ftsSearch("espresso").length, 0);
        assert.equal(dataApi.clearData("history").conversations, 1);
        assert.equal(dataApi.getStats().conversations.messages, 0);
        assert.equal(repos().conversations.searchMessages("espresso").length, 0);
        assert.equal(dataApi.getStats().tasks, 1, "tasks untouched");
        assert.equal(dataApi.clearData("tasks").tasks, 1);
        assert.equal(dataApi.getStats().events, 1);
        const all = dataApi.clearData("everything");
        assert.equal(all.events, 1);
        assert.deepEqual([dataApi.getStats().events, dataApi.getStats().subagentRuns], [0, 0]);
    });
});

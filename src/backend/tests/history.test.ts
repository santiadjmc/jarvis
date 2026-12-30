import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { closeDb } from "../db/connection";
import { MIGRATIONS, runMigrations } from "../db/migrations";
import { createRepositories } from "../db/repositories";
import { repos } from "../db/repositories";
import { ownedBy } from "../db/conversationRepository";
import * as dataApi from "../db/dataApi";
import conversationManager from "../ai/ConversationManager";
import { deriveTitle } from "../utils/sessionTitle";
import { decodeSessionCursor, encodeSessionCursor, toHistoryMessage } from "../server/ws/sessionsApi";

function forget(): void {
    const manager = conversationManager as any;
    manager.conversations.clear();
    manager.sessionIndex.clear();
    manager.compacting.clear();
    manager.compactedAt.clear();
}

test("deriveTitle cleans markdown, keeps leading numbers and truncates on a word boundary", () => {
    assert.equal(deriveTitle("  **Plan** my trip  "), "Plan my trip");
    assert.equal(deriveTitle("# Heading\nbody"), "Heading");
    assert.equal(deriveTitle("2024 budget review"), "2024 budget review");
    assert.equal(deriveTitle("- [docs](http://x.test) please"), "docs please");
    assert.equal(deriveTitle("\n\n   \nsecond line wins"), "second line wins");
    assert.equal(deriveTitle("   "), null);
    const long = deriveTitle("word ".repeat(40))!;
    assert.ok(long.length <= 61);
    assert.ok(long.endsWith("…"));
    assert.ok(!long.includes("wor…"));
});

test("a compacted conversation restores its summary and kept tail with the same id", () => {
    const owner = "key-compact";
    const conv = conversationManager.getOrCreate(owner, "s-compact", "be brief", "fake/fast");
    for (let i = 1; i <= 30; i++) {
        conversationManager.addMessage(conv.id, { role: i % 2 ? "user" : "assistant", content: `m${i}`, timestamp: 1000 + i });
    }
    const plan = conversationManager.prepareCompact(conv.id);
    conversationManager.applyCompaction(conv.id, "they counted to thirty", plan.keepTail, plan.snapshotLast);
    conversationManager.addMessage(conv.id, { role: "user", content: "m31", timestamp: 2000 });
    const before = conversationManager.getMessages(conv.id).map(m => m.content);

    forget();
    closeDb();
    const restored = conversationManager.getOrCreate(owner, "s-compact", "ignored prompt", "fake/fast");
    assert.equal(restored.id, conv.id);
    assert.equal(restored.systemPrompt, "be brief");
    assert.deepEqual(restored.messages.map(m => m.content), before);
    assert.equal(restored.messages[0].role, "system");
    assert.match(restored.messages[1].content, /^\[Conversation summary so far\]\nthey counted to thirty$/);
    assert.equal(repos().conversations.listConversations({ limit: 100 }).filter(c => c.sessionId === "s-compact").length, 1);
});

test("a restored conversation never starts its tail with an orphaned tool result", () => {
    const owner = "key-tools";
    const conv = conversationManager.getOrCreate(owner, "s-tools", "sys", "fake/fast");
    conversationManager.addMessage(conv.id, { role: "user", content: "go", timestamp: 1 });
    conversationManager.addMessage(conv.id, { role: "assistant", content: "", timestamp: 2, toolCalls: [{ id: "c1", type: "function", function: { name: "t", arguments: {} } }] });
    conversationManager.addMessage(conv.id, { role: "tool", content: "done", timestamp: 3, tool_name: "t", tool_call_id: "c1" });
    const rows = repos().conversations.messages(conv.id);
    assert.equal(rows[1].toolCalls?.length, 1);
    forget();
    const restored = conversationManager.getOrCreate(owner, "s-tools", "sys", "fake/fast");
    assert.deepEqual(restored.messages.map(m => m.role), ["system", "user", "assistant", "tool"]);
    assert.equal(restored.messages[2].toolCalls?.[0].function.name, "t");
});

test("a tainted conversation comes back tainted", () => {
    const owner = "key-taint";
    const conv = conversationManager.getOrCreate(owner, "s-taint", "sys", "fake/fast");
    conv.provenance = { tainted: true, sources: new Set(["web_search"]) };
    conversationManager.addMessage(conv.id, { role: "user", content: "read this", timestamp: 1 });
    forget();
    const restored = conversationManager.getOrCreate(owner, "s-taint", "sys", "fake/fast");
    assert.equal(restored.provenance?.tainted, true);
});

test("owner matching covers the key id and legacy key:device identities only", () => {
    assert.equal(ownedBy("k1", "k1"), true);
    assert.equal(ownedBy("k1:device-a", "k1"), true);
    assert.equal(ownedBy("k10", "k1"), false);
    assert.equal(ownedBy("k1x:device", "k1"), false);

    const { conversations } = repos();
    conversations.upsertConversation({ id: "own-a", sessionId: "same", clientId: "k1:device-a", createdAt: 1, updatedAt: 1 });
    conversations.upsertConversation({ id: "own-b", sessionId: "same", clientId: "k10", createdAt: 2, updatedAt: 2 });
    assert.equal(conversations.findBySession("k1", "same")?.id, "own-a");
    assert.equal(conversations.findBySession("k10", "same")?.id, "own-b");
    assert.equal(conversations.findBySession("k", "same"), null);
    assert.equal(conversations.findBySession("k%", "same"), null);
});

test("listSessions shows one entry per session and pages with a stable keyset", () => {
    const { conversations } = repos();
    const owner = "k-list";
    conversations.upsertConversation({ id: "dup-old", sessionId: "dup", clientId: owner, createdAt: 10, updatedAt: 10 });
    conversations.upsertConversation({ id: "dup-new", sessionId: "dup", clientId: owner, createdAt: 20, updatedAt: 20 });
    for (let i = 0; i < 4; i++) conversations.upsertConversation({ id: `tie-${i}`, sessionId: `tie-${i}`, clientId: owner, createdAt: 30, updatedAt: 30 });
    const seen: string[] = [];
    let cursor: { updatedAt: number; id: string } | undefined;
    for (let guard = 0; guard < 10; guard++) {
        const page = conversations.listSessions(owner, { limit: 2, before: cursor });
        seen.push(...page.sessions.map(s => s.sessionId));
        if (!page.next) break;
        cursor = page.next;
    }
    assert.deepEqual(seen, ["tie-3", "tie-2", "tie-1", "tie-0", "dup"]);
    assert.deepEqual(conversations.deleteSession(owner, "dup").sort(), ["dup-new", "dup-old"]);
});

test("cursor helpers round-trip and reject garbage", () => {
    const cursor = { updatedAt: 1234, id: "abc" };
    assert.deepEqual(decodeSessionCursor(encodeSessionCursor(cursor)), cursor);
    assert.equal(decodeSessionCursor("%%%"), null);
    assert.equal(decodeSessionCursor(Buffer.from("[\"x\",1]").toString("base64url")), null);
});

test("toHistoryMessage summarises stored tool calls and skips malformed ones", () => {
    const base = { id: 1, conversationId: "c", seq: 3, role: "assistant" as const, content: "x", createdAt: 5, model: "m", toolName: null, toolCallId: null, toolResults: null, promptTokens: null, completionTokens: null, imageRef: "img-1" };
    const out = toHistoryMessage({ ...base, toolCalls: [{ id: "a", type: "function", function: { name: "web_search", arguments: { q: "x" } } }, { nonsense: true }] });
    assert.deepEqual(out.toolCalls, [{ id: "a", name: "web_search", arguments: { q: "x" } }]);
    assert.equal(out.imageRef, "img-1");
    assert.equal(out.model, "m");
    assert.equal(toHistoryMessage({ ...base, toolCalls: null }).toolCalls, undefined);
});

test("the CLI data API and search_history still read the same repository rows", () => {
    const conv = conversationManager.getOrCreate("k-cli:dev", "s-cli", "sys", "fake/fast");
    conversationManager.addMessage(conv.id, { role: "user", content: "remember the zeppelin hangar", timestamp: 1 });
    const listed = dataApi.listConversations({ limit: 1000 }).find(c => c.id === conv.id)!;
    assert.equal(listed.title, "remember the zeppelin hangar");
    assert.equal(listed.messageCount, 1);
    assert.equal(dataApi.getConversation(conv.id)!.messages.length, 1);
    assert.ok(dataApi.searchConversations("zeppelin").some(r => r.conversation.id === conv.id));
    assert.equal(repos().conversations.searchMessages("zeppelin", { owner: "k-cli" }).length, 1);
    assert.equal(repos().conversations.searchMessages("zeppelin", { owner: "k-other" }).length, 0);
    assert.equal(repos().conversations.searchMessages("zeppelin", { clientId: "k-cli:dev" }).length, 1);
});

test("migration v3 keeps existing history and adds titles, image refs and restore points", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db, MIGRATIONS.filter(m => m.version <= 2));
    db.prepare("INSERT INTO conversations (id, session_id, client_id, created_at, updated_at, message_count) VALUES ('old', 's', 'c', 1, 1, 1)").run();
    db.prepare("INSERT INTO messages (conversation_id, seq, role, content, created_at) VALUES ('old', 1, 'user', 'legacy text', 1)").run();
    db.prepare("INSERT INTO compactions (conversation_id, summary, messages_summarized, created_at) VALUES ('old', 'legacy summary', 1, 1)").run();
    assert.deepEqual(runMigrations(db, MIGRATIONS.filter(m => m.version <= 3)), [3]);
    const repo = createRepositories(db).conversations;
    assert.equal(repo.getConversation("old")!.title, null);
    assert.equal(repo.messages("old")[0].imageRef, null);
    assert.equal(repo.compactions("old")[0].keptFromSeq, null);
    assert.deepEqual(runMigrations(db, MIGRATIONS.filter(m => m.version <= 3)), []);
});

test("migration v4 upgrades v3 data: tasks keep their rows with retry defaults and the proactive inbox appears", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db, MIGRATIONS.filter(m => m.version <= 3));
    db.prepare("INSERT INTO scheduled_tasks (id, instructions, due_at, recurring_every_ms, created_at, origin, origin_sources) VALUES ('t1', 'water', 5, 60000, 1, 'external', '[\"web\"]')").run();
    assert.deepEqual(runMigrations(db, MIGRATIONS.filter(m => m.version <= 4)), [4]);
    const r = createRepositories(db);
    const task = r.tasks.get("t1")!;
    assert.equal(task.instructions, "water");
    assert.equal(task.origin, "external");
    assert.deepEqual(task.originSources, ["web"]);
    assert.equal(task.status, "pending");
    assert.equal(task.attempts, 0);
    assert.equal(task.lastError, null);
    assert.equal(task.owner, null);
    assert.equal(task.modelRole, null);
    assert.equal(r.tasks.listDue(10).length, 1);
    const entry = r.proactive.insert({ owner: "k", taskId: "t1", title: "water", firedAt: 7, status: "ok", content: "drink" });
    assert.equal(entry.readAt, null);
    assert.equal(r.proactive.listUnread("k", 10).length, 1);
    assert.equal(r.proactive.markRead("k", [entry.id, "missing"], 9), 1);
    assert.equal(r.proactive.markRead("other", [entry.id], 9), 0);
    assert.equal(r.proactive.listUnread("k", 10).length, 0);
    assert.deepEqual(runMigrations(db, MIGRATIONS.filter(m => m.version <= 4)), []);
});

test("migration v5 removes only orphaned scheduler run conversations", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    runMigrations(db, MIGRATIONS.filter(m => m.version <= 4));
    const add = db.prepare("INSERT INTO conversations (id, session_id, client_id, created_at, updated_at, message_count) VALUES (?, ?, ?, 1, 1, 1)");
    add.run("tmp1", "proactive-abc", "proactive-scheduler");
    add.run("tmp2", "proactive-def", "proactive-scheduler");
    add.run("keep-session", "jarvis-proactive", "key-1");
    add.run("keep-lookalike", "proactive-mine", "key-1:dev");
    add.run("keep-other", "s1", "proactive-scheduler");
    for (const id of ["tmp1", "tmp2", "keep-session", "keep-lookalike", "keep-other"]) {
        db.prepare("INSERT INTO messages (conversation_id, seq, role, content, created_at) VALUES (?, 1, 'user', 'x', 1)").run(id);
    }
    assert.deepEqual(runMigrations(db, MIGRATIONS.filter(m => m.version <= 5)), [5]);
    const ids = (db.prepare("SELECT id FROM conversations ORDER BY id").all() as any[]).map(r => r.id);
    assert.deepEqual(ids, ["keep-lookalike", "keep-other", "keep-session"]);
    const messages = (db.prepare("SELECT conversation_id FROM messages ORDER BY conversation_id").all() as any[]).map(r => r.conversation_id);
    assert.deepEqual(messages, ["keep-lookalike", "keep-other", "keep-session"]);
    assert.deepEqual(runMigrations(db, MIGRATIONS.filter(m => m.version <= 5)), []);
});

test("migration v6 adds the session model override and keeps existing conversations", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db, MIGRATIONS.filter(m => m.version <= 5));
    db.prepare("INSERT INTO conversations (id, session_id, client_id, model, created_at, updated_at, message_count) VALUES ('c1', 's1', 'key-1', 'fast', 1, 1, 0)").run();
    assert.deepEqual(runMigrations(db), [6, 7, 8, 9, 10, 11, 12, 13, 14]);
    const row = db.prepare("SELECT model, model_override FROM conversations WHERE id = 'c1'").get() as any;
    assert.equal(row.model, "fast");
    assert.equal(row.model_override, null);
    const store = createRepositories(db).conversations;
    assert.equal(store.setModelOverride("c1", "fake/extra"), true);
    assert.equal(store.getConversation("c1")!.modelOverride, "fake/extra");
    assert.equal(store.setModelOverride("c1", null), true);
    assert.equal(store.getConversation("c1")!.modelOverride, null);
    assert.deepEqual(runMigrations(db), []);
});

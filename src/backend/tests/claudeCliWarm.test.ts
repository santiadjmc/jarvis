import "./isolateDataDir";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { HarnessOptions, OllamaChatOptions, OllamaTool } from "../types/ai";
import type { ProviderConfig } from "../config/schema";
import { runMigrations } from "../db/migrations";
import { ClaudeCliAdapter } from "../ai/providers/claudeCli";
import { McpBridge } from "../ai/providers/claudeCli/bridge";
import { validateConfig } from "../config/schema";
import type { ChatStreamChunk } from "../ai/providers/types";

const root = mkdtempSync(join(tmpdir(), "jarvis-claude-warm-"));
const binary = join(root, "claude");
copyFileSync(join(__dirname, "fixtures", "fakeClaudeWarm.js"), binary);
chmodSync(binary, 0o755);
const adapters: ClaudeCliAdapter[] = [];
after(async () => {
    for (const adapter of adapters) await adapter.close();
    rmSync(root, { recursive: true, force: true });
});

function rig(extra: Partial<ProviderConfig> = {}) {
    const dir = mkdtempSync(join(root, "run-"));
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const cfg = { id: "claude", type: "claude-cli", authMode: "none", enabled: true, flavor: "auto", binaryPath: binary, passEnv: ["FAKE_DIR"], voiceWarm: true, ...extra } as ProviderConfig;
    const adapter = new ClaudeCliAdapter(cfg, {
        db: () => db,
        workDir: join(dir, "work"),
        env: { PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_CONFIG_DIR: join(dir, "claude-config"), FAKE_DIR: dir },
        bridge: new McpBridge(),
    });
    adapters.push(adapter);
    const lines = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : []);
    return { adapter, spawns: () => lines("spawns.jsonl"), turns: () => lines("turns.jsonl") };
}

async function collect(stream: AsyncGenerator<ChatStreamChunk>): Promise<string> {
    let out = "";
    for await (const c of stream) out += c.content;
    return out;
}

const sys = (content = "You are Jarvis.") => ({ role: "system" as const, content });
const user = (content: string) => ({ role: "user" as const, content });
const assistant = (content: string) => ({ role: "assistant" as const, content });
const harness = (key: string, extra: Partial<HarnessOptions> = {}, runTool?: HarnessOptions["runTool"]): HarnessOptions => ({ sessionKey: key, runTool: runTool ?? (async () => ({ text: "unused", isError: false })), ...extra });
const clock: OllamaTool = { type: "function", function: { name: "get_time", description: "Current time", parameters: { type: "object", properties: {} } } };

function voiceTurn(r: ReturnType<typeof rig>, messages: OllamaChatOptions["messages"], key: string, extra: Partial<OllamaChatOptions> = {}, hx: Partial<HarnessOptions> = {}) {
    return r.adapter.chatStream({ model: "haiku", messages, voice: true, harness: harness(key, { voiceContext: { key: "p1", recall: "" }, ...hx }), ...extra });
}

test("a voice turn keeps one process alive and the next turn reuses it", async () => {
    const r = rig();
    const first = await collect(voiceTurn(r, [sys(), user("first question")], "conv-1"));
    assert.match(first, /^pid \d+ turn 1$/);
    const pid = first.split(" ")[1];
    const second = await collect(voiceTurn(r, [sys(), user("first question"), assistant(first), user("second question")], "conv-1"));
    assert.equal(second, `pid ${pid} turn 2`);
    assert.equal(r.spawns().length, 1);
    assert.equal(r.turns().length, 2);
    assert.equal(r.turns()[1].prompt, "second question");
    await r.adapter.close();
});

test("text turns never use the warm process and a missing flag keeps today's per-turn spawn", async () => {
    const r = rig();
    await collect(r.adapter.chatStream({ model: "haiku", messages: [sys(), user("typed")], harness: harness("conv-text") }));
    assert.equal(r.spawns().length, 1);
    await collect(r.adapter.chatStream({ model: "haiku", messages: [sys(), user("typed again")], harness: harness("conv-text") }));
    assert.equal(r.spawns().length, 2);
    const off = rig({ voiceWarm: false });
    await collect(voiceTurn(off, [sys(), user("a")], "conv-off"));
    await collect(voiceTurn(off, [sys(), user("a"), assistant("whatever"), user("b")], "conv-off"));
    assert.equal(off.spawns().length, 2);
    await r.adapter.close();
    await off.adapter.close();
});

test("the warm process is dropped when the history no longer matches what the model said", async () => {
    const r = rig();
    const first = await collect(voiceTurn(r, [sys(), user("one")], "conv-edit"));
    await collect(voiceTurn(r, [sys(), user("one"), assistant("only the part that was spoken"), user("two")], "conv-edit"));
    assert.equal(r.spawns().length, 2);
    assert.notEqual(first, "");
    await r.adapter.close();
});

test("a different conversation, tool set or prompt starts a new process", async () => {
    const r = rig();
    const a = await collect(voiceTurn(r, [sys(), user("one")], "conv-a"));
    await collect(voiceTurn(r, [sys(), user("one")], "conv-b"));
    assert.equal(r.spawns().length, 2);
    const b = await collect(voiceTurn(r, [sys(), user("one"), assistant(a), user("two")], "conv-b", {}, { voiceContext: { key: "other", recall: "" } }));
    assert.equal(r.spawns().length, 3);
    const c = await collect(voiceTurn(r, [sys(), user("one"), assistant(a), user("two"), assistant(b), user("three")], "conv-b", { tools: [clock] }, { voiceContext: { key: "other", recall: "" } }));
    assert.equal(r.spawns().length, 4);
    assert.notEqual(c, "");
    await r.adapter.close();
});

test("memories recalled for a later turn travel with the user message instead of the system prompt", async () => {
    const r = rig();
    const first = await collect(voiceTurn(r, [sys(), user("one")], "conv-recall"));
    await collect(voiceTurn(r, [sys("You are Jarvis.\n\n[Relevant memories]\n- likes tea"), user("one"), assistant(first), user("what do I like")], "conv-recall", {}, { voiceContext: { key: "p1", recall: "[Relevant memories]\n- likes tea" } }));
    assert.equal(r.spawns().length, 1);
    assert.match(r.turns()[1].prompt, /^\[Context for this reply\]\n\[Relevant memories\]\n- likes tea\n\nwhat do I like$/);
    await r.adapter.close();
});

test("tools called during a warm turn reach the current turn's harness", async () => {
    const r = rig();
    const seen: string[] = [];
    const out = await collect(voiceTurn(r, [sys(), user(`@@tool {"tool":"get_time"}@@`)], "conv-tool", { tools: [clock] }, { runTool: async call => { seen.push(call.name); return { text: "12:00", isError: false }; } }));
    assert.match(out, /Tool said: 12:00/);
    const out2 = await collect(voiceTurn(r, [sys(), user("x"), assistant("Tool said: 12:00"), user(`@@tool {"tool":"get_time"}@@`)], "conv-tool", { tools: [clock] }, { runTool: async call => { seen.push(`second:${call.name}`); return { text: "13:00", isError: false }; } }));
    assert.match(out2, /Tool said: 13:00/);
    assert.deepEqual(seen, ["get_time", "second:get_time"]);
    assert.equal(r.spawns().length, 1);
    await r.adapter.close();
});

test("a warm process that dies mid-turn is replaced by a fresh one without losing the answer", async () => {
    const r = rig();
    const first = await collect(voiceTurn(r, [sys(), user("one")], "conv-die"));
    const out = await collect(voiceTurn(r, [sys(), user("one"), assistant(first), user("@@dieonce@@")], "conv-die"));
    assert.match(out, /turn 1$/);
    assert.notEqual(out.split(" ")[1], first.split(" ")[1]);
    assert.equal(r.spawns().length, 2);
    await r.adapter.close();
});

test("cancelling a warm turn kills the process and the next turn starts a fresh one", async () => {
    const r = rig();
    const abort = new AbortController();
    const stream = voiceTurn(r, [sys(), user(`@@slow {"ms":5000}@@`)], "conv-abort", { signal: abort.signal });
    setTimeout(() => abort.abort(), 900);
    assert.equal(await collect(stream), "");
    const next = await collect(voiceTurn(r, [sys(), user("again")], "conv-abort"));
    assert.match(next, /turn 1$/);
    assert.equal(r.spawns().length, 2);
    await r.adapter.close();
});

test("an idle warm process is shut down after the configured time", async () => {
    const r = rig({ voiceWarmIdleMs: 120 });
    const first = await collect(voiceTurn(r, [sys(), user("one")], "conv-idle"));
    await new Promise(resolve => setTimeout(resolve, 400));
    const second = await collect(voiceTurn(r, [sys(), user("one"), assistant(first), user("two")], "conv-idle"));
    assert.equal(r.spawns().length, 2);
    assert.equal(r.spawns()[1].resumed, true);
    assert.match(second, /turn 1$/);
    await r.adapter.close();
});

test("the warm process keeps every restriction of the per-turn spawn", async () => {
    const r = rig();
    await collect(voiceTurn(r, [sys(), user("one")], "conv-flags", { tools: [clock] }));
    const args: string[] = r.spawns()[0].args;
    const flag = (name: string) => args[args.indexOf(name) + 1];
    assert.equal(flag("--tools"), "");
    assert.equal(flag("--permission-mode"), "dontAsk");
    assert.equal(flag("--setting-sources"), "");
    assert.ok(args.includes("--strict-mcp-config"));
    assert.ok(args.includes("--disable-slash-commands"));
    assert.ok(flag("--disallowedTools").split(",").includes("Bash"));
    assert.ok(!args.includes("--dangerously-skip-permissions"));
    await r.adapter.close();
});

test("the provider schema accepts the warm options only for claude-cli", () => {
    const base = { version: 1, models: [], roles: {} };
    const ok = validateConfig({ ...base, providers: [{ id: "claude", type: "claude-cli", voiceWarm: true, voiceWarmIdleMs: 60000 }] });
    assert.equal(ok.providers[0].voiceWarm, true);
    assert.throws(() => validateConfig({ ...base, providers: [{ id: "x", type: "openai-compatible", baseUrl: "http://x.test/v1", authMode: "none", voiceWarm: true }] }), /only apply to claude-cli/);
});

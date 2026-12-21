import "./isolateDataDir";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { HarnessOptions, OllamaChatOptions, OllamaTool } from "../types/ai";
import { validateConfig, type ProviderConfig } from "../config/schema";
import { runMigrations } from "../db/migrations";
import { ClaudeCliAdapter } from "../ai/providers/claudeCli";
import { buildArgs } from "../ai/providers/claudeCli/args";
import { classifyFailure } from "../ai/providers/claudeCli/errors";
import { McpBridge, mcpToolName } from "../ai/providers/claudeCli/bridge";
import { createAdapter } from "../ai/providers/factory";
import { ProviderRegistry } from "../ai/providers/registry";
import { chatWithFallback, streamWithFallback } from "../ai/providers/fallback";
import { ProviderError, UnsupportedOperationError, type ChatStreamChunk } from "../ai/providers/types";

const root = mkdtempSync(join(tmpdir(), "jarvis-claude-test-"));
const binary = join(root, "claude");
copyFileSync(join(__dirname, "fixtures", "fakeClaude.js"), binary);
chmodSync(binary, 0o755);
after(() => rmSync(root, { recursive: true, force: true }));

interface Rig {
    adapter: ClaudeCliAdapter;
    db: DatabaseSync;
    dir: string;
    invocations(): any[];
    bridgeLog(): any[];
    cfg: ProviderConfig;
}

function provider(extra: Partial<ProviderConfig> = {}): ProviderConfig {
    return { id: "claude", type: "claude-cli", authMode: "none", enabled: true, flavor: "auto", binaryPath: binary, ...extra } as ProviderConfig;
}

function rig(extra: Partial<ProviderConfig> = {}, env: NodeJS.ProcessEnv = {}, timeoutMs?: number): Rig {
    const dir = mkdtempSync(join(root, "run-"));
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const cfg = provider(extra);
    const adapter = new ClaudeCliAdapter(cfg, {
        db: () => db,
        workDir: join(dir, "work"),
        env: { PATH: process.env.PATH, HOME: process.env.HOME, FAKE_DIR: dir, ...env },
        bridge: new McpBridge(),
        timeoutMs,
    });
    const lines = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : []);
    return { adapter, db, dir, cfg, invocations: () => lines("invocations.jsonl").filter(l => l.args), bridgeLog: () => lines("bridge.jsonl") };
}

async function collect(stream: AsyncGenerator<ChatStreamChunk>): Promise<{ content: string; thinking: string; final?: ChatStreamChunk; chunks: ChatStreamChunk[] }> {
    const chunks: ChatStreamChunk[] = [];
    let content = "";
    let thinking = "";
    for await (const c of stream) {
        chunks.push(c);
        content += c.content;
        thinking += c.thinking;
    }
    return { content, thinking, final: chunks.find(c => c.done), chunks };
}

const system = { role: "system" as const, content: "You are Jarvis. Persona text." };
const user = (content: string) => ({ role: "user" as const, content });
const assistant = (content: string) => ({ role: "assistant" as const, content });

function harness(key: string, runTool?: HarnessOptions["runTool"]): HarnessOptions {
    return { sessionKey: key, runTool: runTool ?? (async () => ({ text: "unused", isError: false })) };
}

const flagValue = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

const clock: OllamaTool = { type: "function", function: { name: "get_time", description: "Current time", parameters: { type: "object", properties: {} } } };
const writer: OllamaTool = { type: "function", function: { name: "write_file", description: "Write a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } };

test("streams text, thinking, usage and stop reason from stream-json", async () => {
    const r = rig();
    const out = await collect(r.adapter.chatStream({ model: "sonnet", messages: [system, user('@@text {"reply":"Hello there friend","thinking":"Considering."}@@')] }));
    assert.equal(out.content, "Hello there friend");
    assert.equal(out.thinking, "Considering.");
    assert.deepEqual(out.final?.usage, { promptTokens: 11, completionTokens: 7 });
    assert.equal(out.final?.stopReason, "stop");
    assert.equal(out.final?.done, true);
    assert.equal(out.chunks.filter(c => c.done).length, 1);
    assert.ok(out.chunks.filter(c => c.content).length >= 2);
});

test("invocation flags: headless stream-json, model, system prompt file, strict empty MCP config, no persistence without a session", async () => {
    const r = rig();
    await collect(r.adapter.chatStream({ model: "haiku", messages: [system, user("hi")] }));
    const [inv] = r.invocations();
    const a: string[] = inv.args;
    assert.ok(a.includes("-p"));
    assert.equal(flagValue(a, "--output-format"), "stream-json");
    assert.equal(flagValue(a, "--input-format"), "stream-json");
    assert.ok(a.includes("--verbose"));
    assert.ok(a.includes("--include-partial-messages"));
    assert.equal(flagValue(a, "--model"), "haiku");
    assert.equal(inv.systemPrompt, "You are Jarvis. Persona text.");
    assert.ok(a.includes("--strict-mcp-config"));
    assert.deepEqual(inv.mcp, { mcpServers: {} });
    assert.ok(a.includes("--no-session-persistence"));
    assert.ok(!a.includes("--resume") && !a.includes("--session-id"));
    assert.equal(flagValue(a, "--system-prompt-snapshot"), "off");
    assert.ok(inv.cwd.endsWith("work") || inv.cwd.includes("work"));
});

test("built-in Claude Code tools are disabled by default and allowed only through the provider option", async () => {
    const off = rig();
    await collect(off.adapter.chatStream({ model: "sonnet", messages: [system, user("hi")], tools: [clock], harness: harness("conv-tools") }));
    const a: string[] = off.invocations()[0].args;
    assert.equal(flagValue(a, "--tools"), "");
    assert.equal(flagValue(a, "--allowedTools"), "mcp__jarvis");
    assert.ok(!a.some(x => /Bash|Edit|Write|WebFetch/.test(x)));

    const on = rig({ allowedBuiltinTools: ["Read", "Grep"] });
    await collect(on.adapter.chatStream({ model: "sonnet", messages: [system, user("hi")], tools: [clock], harness: harness("conv-tools") }));
    const b: string[] = on.invocations()[0].args;
    assert.equal(flagValue(b, "--tools"), "Read,Grep");
    assert.equal(flagValue(b, "--allowedTools"), "mcp__jarvis,Read,Grep");

    const noBridge = rig();
    await collect(noBridge.adapter.chatStream({ model: "sonnet", messages: [system, user("hi")] }));
    assert.ok(!noBridge.invocations()[0].args.includes("--allowedTools"));
});

test("buildArgs: resume and new sessions, extra args appended last", () => {
    const base = { model: "opus", systemPromptFile: "/tmp/p", mcpConfig: "{}", builtinTools: [], exposeBridge: false, extraArgs: ["--effort", "low"] };
    const resumed = buildArgs({ ...base, session: { mode: "resume", sessionId: "abc" } });
    assert.equal(flagValue(resumed, "--resume"), "abc");
    assert.deepEqual(resumed.slice(-2), ["--effort", "low"]);
    const fresh = buildArgs({ ...base, session: { mode: "new", sessionId: "def" } });
    assert.equal(flagValue(fresh, "--session-id"), "def");
});

test("does not leak Jarvis or API-key environment variables to the child", async () => {
    const r = rig({}, { JARVIS_MASTER_KEY: "secret", AI_API_KEY: "x", ANTHROPIC_API_KEY: "sk-ant-x", OPENAI_API_KEY: "sk-x", KEEP_ME: "1" });
    await collect(r.adapter.chatStream({ model: "sonnet", messages: [system, user("hi")] }));
    assert.deepEqual(r.invocations()[0].envKeys, []);
});

test("session mapping: first turn creates a session, the second resumes it with only the new message", async () => {
    const r = rig();
    const key = "conv-a";
    const first = await collect(r.adapter.chatStream({ model: "sonnet", messages: [system, user("remember pomelo")], harness: harness(key) }));
    const [inv1] = r.invocations();
    const sid = flagValue(inv1.args, "--session-id");
    assert.match(sid, /^[0-9a-f-]{36}$/);
    assert.ok(!inv1.args.includes("--no-session-persistence"));
    const row = r.db.prepare("SELECT * FROM claude_cli_sessions WHERE conversation_id = ?").get(key) as any;
    assert.equal(row.session_id, sid);
    assert.equal(row.turns, 1);

    await collect(r.adapter.chatStream({
        model: "sonnet",
        messages: [system, user("remember pomelo"), assistant(first.content), user("what did I say?")],
        harness: harness(key),
    }));
    const inv2 = r.invocations()[1];
    assert.equal(flagValue(inv2.args, "--resume"), sid);
    assert.ok(!inv2.args.includes("--session-id"));
    assert.equal(inv2.prompt, "what did I say?");
    assert.equal((r.db.prepare("SELECT turns FROM claude_cli_sessions WHERE conversation_id = ?").get(key) as any).turns, 2);
});

test("a history that diverged from the Claude session (another model answered) starts fresh with a compact replay", async () => {
    const r = rig();
    const key = "conv-b";
    await collect(r.adapter.chatStream({ model: "sonnet", messages: [system, user("first")], harness: harness(key) }));
    const old = flagValue(r.invocations()[0].args, "--session-id");
    await collect(r.adapter.chatStream({
        model: "sonnet",
        messages: [system, user("first"), assistant("answer from another model"), user("second")],
        harness: harness(key),
    }));
    const inv = r.invocations()[1];
    const fresh = flagValue(inv.args, "--session-id");
    assert.ok(fresh && fresh !== old);
    assert.ok(!inv.args.includes("--resume"));
    assert.match(inv.prompt, /Earlier conversation, replayed/);
    assert.match(inv.prompt, /User: first/);
    assert.match(inv.prompt, /Assistant: answer from another model/);
    assert.match(inv.prompt, /second$/);
    assert.equal((r.db.prepare("SELECT session_id FROM claude_cli_sessions WHERE conversation_id = ?").get(key) as any).session_id, fresh);
});

test("a lost or expired session is recovered: retry with a fresh session and a history replay", async () => {
    const r = rig();
    const key = "conv-c";
    const first = await collect(r.adapter.chatStream({ model: "sonnet", messages: [system, user("alpha")], harness: harness(key) }));
    const sid = flagValue(r.invocations()[0].args, "--session-id");
    rmSync(join(r.dir, "sessions", sid));

    const out = await collect(r.adapter.chatStream({
        model: "sonnet",
        messages: [system, user("alpha"), assistant(first.content), user("beta")],
        harness: harness(key),
    }));
    const calls = r.invocations();
    assert.equal(calls.length, 3);
    assert.equal(flagValue(calls[1].args, "--resume"), sid);
    const retry = calls[2];
    const replacement = flagValue(retry.args, "--session-id");
    assert.ok(replacement && replacement !== sid);
    assert.match(retry.prompt, /Earlier conversation, replayed/);
    assert.match(retry.prompt, /User: alpha/);
    assert.match(out.content, /^echo:/);
    assert.equal((r.db.prepare("SELECT session_id FROM claude_cli_sessions WHERE conversation_id = ?").get(key) as any).session_id, replacement);
});

test("subagent conversations get their own sessions and dropSession forgets them", async () => {
    const r = rig();
    await collect(r.adapter.chatStream({ model: "sonnet", messages: [system, user("parent")], harness: harness("conv-main") }));
    await collect(r.adapter.chatStream({ model: "sonnet", messages: [system, user("child task")], harness: harness("subagent-run-1") }));
    const [a, b] = r.invocations();
    assert.notEqual(flagValue(a.args, "--session-id"), flagValue(b.args, "--session-id"));
    r.adapter.dropSession("subagent-run-1");
    const rows = r.db.prepare("SELECT conversation_id FROM claude_cli_sessions").all() as any[];
    assert.deepEqual(rows.map(x => x.conversation_id), ["conv-main"]);
});

test("images ride along as base64 content blocks", async () => {
    const r = rig();
    await collect(r.adapter.chatStream({ model: "sonnet", messages: [system, { role: "user", content: "look", images: [{ mime: "image/png", data: "AAAA" }] }] }));
    assert.equal(r.invocations()[0].images, 1);
});

test("cancel kills the whole process group and ends the stream cleanly", async () => {
    const r = rig();
    const abort = new AbortController();
    const seen: string[] = [];
    const run = (async () => {
        for await (const c of r.adapter.chatStream({ model: "sonnet", messages: [system, user("@@hang@@")], signal: abort.signal })) {
            seen.push(c.content);
            abort.abort();
        }
    })();
    await run;
    const pids = JSON.parse(readFileSync(join(r.dir, "hang.pids"), "utf8"));
    const deadline = Date.now() + 6000;
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    while ((alive(pids.parent) || alive(pids.child)) && Date.now() < deadline) await new Promise(res => setTimeout(res, 50));
    assert.equal(alive(pids.parent), false);
    assert.equal(alive(pids.child), false);
    assert.deepEqual(seen, ["partial"]);
});

test("the per-process timeout kills a stuck run and reports it", async () => {
    const r = rig({}, {}, 400);
    await assert.rejects(collect(r.adapter.chatStream({ model: "sonnet", messages: [system, user("@@hang@@")] })), (err: unknown) => err instanceof ProviderError && err.kind === "timeout" && /timed out/.test(err.message));
    const pids = JSON.parse(readFileSync(join(r.dir, "hang.pids"), "utf8"));
    await new Promise(res => setTimeout(res, 300));
    assert.throws(() => process.kill(pids.parent, 0));
});

test("concurrency limit: runs beyond maxConcurrent wait for a free slot", async () => {
    const r = rig({ maxConcurrent: 1 });
    const slow = '@@slow {"ms":300}@@';
    await Promise.all([1, 2, 3].map(() => collect(r.adapter.chatStream({ model: "sonnet", messages: [system, user(slow)] }))));
    const events = readFileSync(join(r.dir, "invocations.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
    const starts = events.filter(e => e.start).map(e => e.start).sort((a, b) => a - b);
    const ends = events.filter(e => e.end).map(e => e.end).sort((a, b) => a - b);
    assert.equal(starts.length, 3);
    assert.ok(starts[1] >= ends[0] - 5);
    assert.ok(starts[2] >= ends[1] - 5);
});

test("usage limit: clear message with the reset time and the right error kind", async () => {
    const r = rig();
    await assert.rejects(
        collect(r.adapter.chatStream({ model: "sonnet", messages: [system, user("@@limit@@")] })),
        (err: unknown) => err instanceof ProviderError && err.kind === "usage_limit" && err.limitReached && /usage limit reached/i.test(err.message) && /resets at/.test(err.message) && err.resetAt === 1798005600000,
    );
});

test("not logged in and missing binary produce actionable errors", async () => {
    const r = rig();
    await assert.rejects(collect(r.adapter.chatStream({ model: "sonnet", messages: [system, user("@@notloggedin@@")] })), (err: unknown) => err instanceof ProviderError && err.kind === "not_logged_in" && /claude auth login/.test(err.message));
    const missing = rig({ binaryPath: join(root, "does-not-exist") });
    await assert.rejects(collect(missing.adapter.chatStream({ model: "sonnet", messages: [system, user("hi")] })), (err: unknown) => err instanceof ProviderError && err.kind === "binary_missing" && /binaryPath/.test(err.message));
    const crash = rig();
    await assert.rejects(collect(crash.adapter.chatStream({ model: "sonnet", messages: [system, user("@@crash@@")] })), (err: unknown) => err instanceof ProviderError && err.kind === "failed" && /boom/.test(err.message));
});

test("classifyFailure recognises the CLI's limit, login and session messages", () => {
    assert.equal(classifyFailure("5-hour limit reached ∙ resets 3pm")?.kind, "usage_limit");
    assert.match(classifyFailure("5-hour limit reached ∙ resets 3pm")?.message ?? "", /resets 3pm/);
    assert.equal(classifyFailure("API Error: 429 rate_limit_error")?.kind, "rate_limit");
    assert.equal(classifyFailure("Not logged in · Please run /login")?.kind, "not_logged_in");
    assert.equal(classifyFailure("No conversation found with session ID: x")?.kind, "session_lost");
    assert.equal(classifyFailure("something else entirely"), undefined);
});

test("MCP bridge: Jarvis tools run through the harness callback and the result flows back to Claude", async () => {
    const r = rig();
    const calls: any[] = [];
    const out = await collect(r.adapter.chatStream({
        model: "sonnet",
        messages: [system, user('@@tool {"tool":"get_time","args":{}}@@')],
        tools: [clock, writer],
        harness: harness("conv-tool", async call => {
            calls.push(call);
            return { text: '{"tool":"get_time","success":true,"data":{"iso":"2026-12-21T20:00:00Z"}}', isError: false };
        }),
    }));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, "get_time");
    assert.match(calls[0].id, /^call_/);
    const log = r.bridgeLog()[0];
    assert.deepEqual(log.init, { name: "jarvis", version: "1.0.0" });
    assert.deepEqual(log.tools, ["get_time", "write_file"]);
    assert.equal(log.call.isError, false);
    assert.match(out.content, /Tool said: .*2026-12-21T20:00:00Z/);
    const inv = r.invocations()[0];
    assert.equal(inv.mcp.mcpServers.jarvis.type, "http");
    assert.match(inv.mcp.mcpServers.jarvis.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.match(inv.mcp.mcpServers.jarvis.headers.Authorization, /^Bearer [a-f0-9]{64}$/);
});

test("MCP bridge: an approval-gated tool that the user denies reports an error result to Claude", async () => {
    const r = rig();
    const out = await collect(r.adapter.chatStream({
        model: "sonnet",
        messages: [system, user('@@tool {"tool":"write_file","args":{"path":"/tmp/x"}}@@')],
        tools: [clock, writer],
        harness: harness("conv-deny", async call => {
            assert.deepEqual(call.arguments, { path: "/tmp/x" });
            return { text: '{"tool":"write_file","success":false,"error":"The user denied this action."}', isError: true };
        }),
    }));
    assert.equal(r.bridgeLog()[0].call.isError, true);
    assert.match(out.content, /Tool failed: .*The user denied this action/);
});

test("MCP bridge: rejects calls with a wrong token and tears the run down afterwards", async () => {
    const bridge = new McpBridge();
    const r = rig();
    const adapter = new ClaudeCliAdapter(r.cfg, { db: () => r.db, workDir: join(r.dir, "work"), env: { PATH: process.env.PATH, FAKE_DIR: r.dir }, bridge });
    const out = await collect(adapter.chatStream({ model: "sonnet", messages: [system, user("@@badauth@@")], tools: [clock], harness: harness("conv-auth") }));
    assert.match(out.content, /status 401/);
    assert.equal(bridge.activeRuns(), 0);
    await bridge.close();
});

test("MCP bridge: tool names are sanitised for MCP and mapped back", () => {
    assert.equal(mcpToolName("device.get time"), "device_get_time");
});

test("without a harness no tools are exposed and no session is stored", async () => {
    const r = rig();
    await collect(r.adapter.chatStream({ model: "sonnet", messages: [system, user("hi")], tools: [clock] }));
    assert.deepEqual(r.invocations()[0].mcp, { mcpServers: {} });
    assert.equal((r.db.prepare("SELECT COUNT(*) AS n FROM claude_cli_sessions").get() as any).n, 0);
});

test("health probe runs a tiny prompt and reports version and login state", async () => {
    const ok = rig();
    const res = await ok.adapter.testConnection();
    assert.equal(res.ok, true, res.error);
    assert.match(res.detail ?? "", /claude 9\.9\.9, logged in \(claude\.ai, max\)/);
    assert.equal(ok.invocations().length, 1);
    assert.equal(flagValue(ok.invocations()[0].args, "--model"), "haiku");
    await ok.adapter.testConnection();
    assert.equal(ok.invocations().length, 1);

    const out = rig({}, { FAKE_LOGGED_IN: "0" });
    const bad = await out.adapter.testConnection();
    assert.equal(bad.ok, false);
    assert.match(bad.error ?? "", /not logged in/i);
    assert.equal(out.invocations().length, 0);

    const missing = rig({ binaryPath: join(root, "nope") });
    const gone = await missing.adapter.testConnection();
    assert.equal(gone.ok, false);
    assert.match(gone.error ?? "", /not found/);
});

test("embeddings are refused explicitly and the config rejects the embedding role on this provider", async () => {
    const r = rig();
    assert.equal(r.adapter.supportsEmbeddings, false);
    await assert.rejects(r.adapter.embed(), UnsupportedOperationError);
    assert.throws(() => validateConfig({
        version: 1,
        providers: [provider()],
        roles: { fast: "claude/sonnet", embedding: "claude/sonnet" },
    }), /no embeddings API/);
});

test("config schema: claude-cli takes no key or URL, and its options are rejected on other types", () => {
    const base = { version: 1, roles: { fast: "claude/sonnet" } };
    assert.doesNotThrow(() => validateConfig({ ...base, providers: [provider({ allowedBuiltinTools: ["Read"], maxConcurrent: 3, extraArgs: ["--effort", "low"] })] }));
    assert.equal(validateConfig({ ...base, providers: [{ id: "claude", type: "claude-cli" }] }).providers[0].authMode, "none");
    assert.throws(() => validateConfig({ ...base, providers: [provider({ authMode: "api-key" })] }), /authMode must be "none"/);
    assert.throws(() => validateConfig({ ...base, providers: [provider({ apiKeyEnv: "SOME_KEY" })] }), /no API key/);
    assert.throws(() => validateConfig({ ...base, providers: [provider({ baseUrl: "http://x.test" })] }), /base URL/);
    assert.throws(() => validateConfig({ ...base, providers: [provider({ type: "openai-compatible", baseUrl: "http://x.test/v1", authMode: "none" })] }), /only apply to claude-cli/);
    assert.throws(() => validateConfig({ ...base, providers: [provider({ fallbackModel: "claude/opus" })] }), /different provider/);
});

test("registry resolves <provider>/<model> refs for claude-cli and the factory builds the adapter", () => {
    const config = validateConfig({
        version: 1,
        providers: [provider()],
        models: [{ ref: "claude/opus" }, { ref: "claude/sonnet" }],
        roles: { fast: "claude/sonnet", deep: "claude/opus", subagent: "claude/haiku" },
    });
    const registry = new ProviderRegistry(config, process.env);
    const deep = registry.resolve("claude/opus");
    assert.equal(deep.adapter.type, "claude-cli");
    assert.equal(deep.model, "opus");
    assert.equal(registry.resolve(config.roles.subagent).model, "haiku");
    assert.equal(createAdapter(provider(), {}).type, "claude-cli");
});

test("fallback: when the limit is hit before any output, the configured fallback provider answers; off by default", async () => {
    process.env.FAKE_DIR = mkdtempSync(join(root, "fb-"));
    const fallbackAdapterCalls: OllamaChatOptions[] = [];
    const build = (fallbackModel?: string) => {
        const config = validateConfig({
            version: 1,
            providers: [
                provider({ ...(fallbackModel ? { fallbackModel } : {}) }),
                { id: "backup", type: "openai-compatible", baseUrl: "http://backup.test/v1", authMode: "none", enabled: true, flavor: "generic" },
            ],
            roles: { fast: "claude/sonnet" },
        });
        const registry = new ProviderRegistry(config, process.env);
        const backup = registry.getAdapter("backup");
        backup.chatStream = async function* (options) {
            fallbackAdapterCalls.push(options);
            yield { content: "from backup", thinking: "", done: false };
            yield { content: "", thinking: "", done: true };
        };
        backup.chat = async options => { fallbackAdapterCalls.push(options); return "backup chat"; };
        return registry;
    };

    const withFallback = build("backup/llama");
    const streamed = await collect(streamWithFallback(withFallback, { model: "claude/sonnet", messages: [system, user("@@limit@@")] }));
    assert.equal(streamed.content, "from backup");
    assert.equal(fallbackAdapterCalls[0].model, "llama");
    assert.equal(await chatWithFallback(withFallback, { model: "claude/sonnet", messages: [system, user("@@limit@@")] }), "backup chat");

    const without = build();
    await assert.rejects(collect(streamWithFallback(without, { model: "claude/sonnet", messages: [system, user("@@limit@@")] })), (err: unknown) => err instanceof ProviderError && err.kind === "usage_limit");
    delete process.env.FAKE_DIR;
});

test("fallback does not mask other failures", async () => {
    process.env.FAKE_DIR = mkdtempSync(join(root, "fb2-"));
    const config = validateConfig({
        version: 1,
        providers: [
            provider({ fallbackModel: "backup/llama" }),
            { id: "backup", type: "openai-compatible", baseUrl: "http://backup.test/v1", authMode: "none", enabled: true, flavor: "generic" },
        ],
        roles: { fast: "claude/sonnet" },
    });
    const registry = new ProviderRegistry(config, process.env);
    await assert.rejects(collect(streamWithFallback(registry, { model: "claude/sonnet", messages: [system, user("@@notloggedin@@")] })), (err: unknown) => err instanceof ProviderError && err.kind === "not_logged_in");
    delete process.env.FAKE_DIR;
});

test("fallback: a limit hit after a tool ran is never retried on the fallback model", async () => {
    const config = validateConfig({
        version: 1,
        providers: [
            provider({ fallbackModel: "backup/llama" }),
            { id: "backup", type: "openai-compatible", baseUrl: "http://backup.test/v1", authMode: "none", enabled: true, flavor: "generic" },
        ],
        roles: { fast: "claude/sonnet" },
    });
    const registry = new ProviderRegistry(config, process.env);
    const calls: string[] = [];
    const backup = registry.getAdapter("backup");
    backup.chatStream = async function* () { calls.push("stream"); yield { content: "again", thinking: "", done: true }; };
    backup.chat = async () => { calls.push("chat"); return "again"; };
    const primary = registry.getAdapter("claude");
    const limit = () => new ProviderError("Claude usage limit reached. It resets later.", "usage_limit", 1798005600000);
    primary.chatStream = async function* (options) {
        await options.harness?.runTool({ id: "c1", name: "get_time", arguments: {} });
        throw limit();
    };
    primary.chat = async options => {
        await options.harness?.runTool({ id: "c1", name: "get_time", arguments: {} });
        throw limit();
    };
    const executed: string[] = [];
    const h = harness("conv-fb", async call => { executed.push(call.name); return { text: "done", isError: false }; });

    const streamErr = await collect(streamWithFallback(registry, { model: "claude/sonnet", messages: [system, user("go")], harness: h })).then(() => undefined, (e: unknown) => e);
    assert.ok(streamErr instanceof ProviderError);
    assert.equal(streamErr.kind, "usage_limit");
    assert.equal(streamErr.resetAt, 1798005600000);
    assert.match(streamErr.message, /usage limit reached/i);
    assert.match(streamErr.message, /not retried on the fallback model/);

    const chatErr = await chatWithFallback(registry, { model: "claude/sonnet", messages: [system, user("go")], harness: h }).then(() => undefined, (e: unknown) => e);
    assert.ok(chatErr instanceof ProviderError && chatErr.kind === "usage_limit");
    assert.deepEqual(calls, []);
    assert.deepEqual(executed, ["get_time", "get_time"]);

    primary.chatStream = async function* () { throw limit(); };
    const noTool = await collect(streamWithFallback(registry, { model: "claude/sonnet", messages: [system, user("go")], harness: h }));
    assert.equal(noTool.content, "again");
});

test("migration 8 creates the claude cli session table", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const cols = (db.prepare("PRAGMA table_info(claude_cli_sessions)").all() as any[]).map(c => c.name);
    assert.deepEqual(cols, ["provider_id", "conversation_id", "session_id", "anchor", "turns", "created_at", "updated_at"]);
});

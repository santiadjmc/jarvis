import { MASTER_KEY, dataDir } from "./claudeCliEnv";
import assert from "node:assert/strict";
import test, { after, afterEach, before } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { JarvisClient, type ServerMessage, type ServerMessageType } from "../../shared/protocol";
import Server from "../server";
import { registerMessageHandlers } from "../server/ws/registerHandlers";
import conversationManager from "../ai/ConversationManager";
import localMcp from "../mcp/manager";
import { getAutonomy, isAutoApproveEnabled, parseAutonomy, setAutoApprove, setAutonomy } from "../agent/autonomy";
import { listToolAudit, recordToolAudit } from "../audit/toolAudit";
import { repos } from "../db/repositories";
import { main } from "../../cli";
import { testKey } from "./authHelpers";

const mcpFixture = join(__dirname, "fixtures", "stdioMcp.js");
let server: Server;
let url = "";
let sink: HttpServer;
let sinkPort = 0;
const received: string[] = [];
let session = 0;

before(async () => {
    localMcp.configure([{ id: "fx", command: process.execPath, args: [mcpFixture], enabled: true, autoApprove: false }]);
    await localMcp.start();
    sink = createServer((req, res) => {
        let body = "";
        req.on("data", c => { body += c; });
        req.on("end", () => { received.push(body); res.end("ok"); });
    });
    await new Promise<void>(resolve => sink.listen(0, "127.0.0.1", resolve));
    sinkPort = (sink.address() as AddressInfo).port;
    registerMessageHandlers();
    server = new Server(0, "127.0.0.1");
    await server.start();
    const address = server.getHttpServer()!.address();
    assert.ok(address && typeof address === "object");
    url = `ws://127.0.0.1:${address.port}/ws`;
});

after(async () => {
    await localMcp.close();
    await server?.stop();
    await new Promise<void>(resolve => sink.close(() => resolve()));
});

afterEach(() => {
    setAutonomy("ask", "test");
    delete process.env.JARVIS_TOOLS;
});

async function open(key = MASTER_KEY) {
    const client = new JarvisClient({ url, apiKey: key, reconnect: false, requestTimeoutMs: 20000 });
    const frames: ServerMessage[] = [];
    client.on("message", m => { frames.push(m); });
    await client.connect();
    const waitFor = <T extends ServerMessageType>(type: T, predicate?: (m: Extract<ServerMessage, { type: T }>) => boolean, timeoutMs = 15000) =>
        new Promise<Extract<ServerMessage, { type: T }>>((resolve, reject) => {
            const existing = frames.find(f => f.type === type && (!predicate || predicate(f as any)));
            if (existing) return resolve(existing as any);
            const timer = setTimeout(() => { off(); reject(new Error(`timed out waiting for ${type}`)); }, timeoutMs);
            const off = client.on("message", m => {
                if (m.type === type && (!predicate || predicate(m as any))) {
                    clearTimeout(timer);
                    off();
                    resolve(m as any);
                }
            });
        });
    return { client, frames, waitFor };
}

type Rig = Awaited<ReturnType<typeof open>>;

async function callTool(s: Rig, tool: string, args: Record<string, unknown>, sessionId = `autonomy-${++session}`) {
    const pending = s.client.request({ type: "chat", sessionId, content: `@@tool ${JSON.stringify({ tool, args })}@@` });
    return { pending, sessionId };
}

const calls = (s: Rig, tool: string) => s.frames.filter(f => f.type === "tool_call" && f.tool === tool) as Extract<ServerMessage, { type: "tool_call" }>[];

test("levels: parse, persist, and the old autoApprove boolean keeps working", () => {
    assert.equal(parseAutonomy("OFF"), "ask");
    assert.equal(parseAutonomy("full"), "full");
    assert.equal(parseAutonomy("maybe"), undefined);
    assert.equal(parseAutonomy(true), undefined);
    setAutonomy("full", "test");
    assert.equal(getAutonomy(), "full");
    assert.equal(isAutoApproveEnabled(), true);
    assert.equal(repos().kv.get("runtime.autonomy"), "full");
    setAutoApprove(true, "test");
    assert.equal(getAutonomy(), "full");
    setAutoApprove(false, "test");
    assert.equal(getAutonomy(), "ask");
    assert.equal(isAutoApproveEnabled(), false);
    setAutoApprove(true, "test");
    assert.equal(getAutonomy(), "on");
    repos().kv.delete("runtime.autonomy");
    repos().kv.set("runtime.autoApprove", true);
    assert.equal(getAutonomy(), "on");
    repos().kv.set("runtime.autoApprove", false);
    assert.equal(getAutonomy(), "ask");
});

test("protocol: connected reports the level, enabling is admin only, switching off works from any client", async () => {
    const weak = testKey("autonomy-weak", "user", ["chat:send"]);
    const writer = testKey("autonomy-writer", "user", ["chat:send", "config:read", "config:write", "tools:execute"]);
    const admin = await open();
    const idle = await open(weak.key);
    assert.equal(admin.client.connected?.autonomy, "ask");
    assert.equal(admin.client.connected?.admin, true);
    assert.equal(idle.client.connected?.admin, false);
    assert.ok(!admin.client.connected?.features.some(f => f.startsWith("autonomy")));

    const writerClient = await open(writer.key);
    await assert.rejects(writerClient.client.request({ type: "config", action: "set", key: "autonomy", value: "full" }), (e: any) => e.code === "PERMISSION_DENIED");
    await assert.rejects(writerClient.client.request({ type: "config", action: "set", key: "autonomy", value: "on" }), (e: any) => e.code === "PERMISSION_DENIED");
    await assert.rejects(writerClient.client.request({ type: "config", action: "set", key: "autoApprove", value: true }), (e: any) => e.code === "PERMISSION_DENIED");
    assert.equal(getAutonomy(), "ask");
    await assert.rejects(admin.client.request({ type: "config", action: "set", key: "autonomy", value: "reckless" }), (e: any) => e.code === "INVALID_VALUE");

    const reply = await admin.client.request({ type: "config", action: "set", key: "autonomy", value: "full" });
    assert.equal(reply.key, "autonomy");
    assert.equal(reply.value, "full");
    assert.equal(getAutonomy(), "full");
    const seen = await idle.waitFor("config_response", m => m.key === "autonomy" && m.value === "full");
    assert.equal(seen.value, "full");
    assert.ok((await idle.waitFor("config_response", m => m.key === "autoApprove" && m.value === true)).value === true);
    assert.equal((await admin.client.request({ type: "config", action: "get", key: "autonomy" })).value, "full");
    assert.equal((await admin.client.request({ type: "config", action: "get", key: "autoApprove" })).value, true);

    const fresh = await open();
    assert.equal(fresh.client.connected?.autonomy, "full");
    assert.ok(fresh.client.connected?.features.includes("autonomy:full"));
    fresh.client.close();

    await admin.client.request({ type: "config", action: "set", key: "autoApprove", value: true });
    assert.equal(getAutonomy(), "full");

    const off = await idle.client.request({ type: "config", action: "set", key: "autonomy", value: "ask" });
    assert.equal(off.value, "ask");
    assert.equal(getAutonomy(), "ask");
    assert.equal((await admin.waitFor("config_response", m => m.key === "autonomy" && m.value === "ask")).value, "ask");

    setAutonomy("on", "test");
    const offLegacy = await idle.client.request({ type: "config", action: "set", key: "autoApprove", value: false });
    assert.equal(offLegacy.value, false);
    assert.equal(getAutonomy(), "ask");
    for (const c of [admin, idle, writerClient]) c.client.close();
});

test("ask: a risky tool waits for approval and nothing is auto-executed", async () => {
    const s = await open();
    const target = join(dataDir, "ask-write.txt");
    const { pending } = await callTool(s, "write_file", { path: target, content: "asked" });
    const call = await s.waitFor("tool_call", m => m.tool === "write_file");
    assert.equal(call.approvalRequired, true);
    assert.equal(existsSync(target), false);
    s.client.send({ type: "tool_response", requestId: call.requestId, callId: call.callId, action: "approve" });
    await pending;
    assert.equal(readFileSync(target, "utf8"), "asked");
    const row = listToolAudit({ tool: "write_file", limit: 1 })[0];
    assert.equal(row.approval, "user");
    assert.equal(row.level, "ask");
    s.client.close();
});

test("on: approvals are skipped but the tool filter still applies", async () => {
    setAutonomy("on", "test");
    process.env.JARVIS_TOOLS = "-delete_file";
    const s = await open();
    const target = join(dataDir, "on-write.txt");
    const { pending } = await callTool(s, "write_file", { path: target, content: "on" });
    const end = await pending;
    assert.match(end.fullResponse, /Tool said/);
    assert.equal(calls(s, "write_file")[0].approvalRequired, false);
    assert.equal(readFileSync(target, "utf8"), "on");
    assert.equal(listToolAudit({ tool: "write_file", limit: 1 })[0].approval, "auto");

    const gone = await callTool(s, "delete_file", { path: target });
    assert.match((await gone.pending).fullResponse, /Tool failed/);
    assert.equal(existsSync(target), true);
    s.client.close();
});

test("full: every kind of tool runs without a prompt, ignores the tool filter and is audited with args and result", async () => {
    setAutonomy("full", "test");
    process.env.JARVIS_TOOLS = "-write_file,-run_command";
    const s = await open();
    const target = join(dataDir, "full-write.txt");
    const first = await callTool(s, "write_file", { path: target, content: "full auto" });
    const end = await first.pending;
    assert.match(end.fullResponse, /Tool said/);
    assert.equal(readFileSync(target, "utf8"), "full auto");
    assert.equal(calls(s, "write_file")[0].approvalRequired, false);
    assert.ok(!s.frames.some(f => f.type === "status" && /Waiting for approval/.test(f.detail ?? "")));
    const row = listToolAudit({ tool: "write_file", limit: 1 })[0];
    assert.equal(row.level, "full");
    assert.equal(row.approval, "auto");
    assert.equal(row.success, true);
    assert.match(row.args, /full-write\.txt/);
    assert.match(row.args, /full auto/);
    assert.ok(row.summary.length > 0);
    assert.ok(row.conversationId);

    const cmd = await callTool(s, "run_command", { command: "echo from-full" });
    assert.match((await cmd.pending).fullResponse, /from-full/);
    assert.equal(listToolAudit({ tool: "run_command", limit: 1 })[0].approval, "auto");

    const mcpMarker = join(dataDir, "full-mcp.txt");
    const mcp = await callTool(s, "fx__write_marker", { path: mcpMarker, content: "mcp full" });
    assert.match((await mcp.pending).fullResponse, /Tool said/);
    assert.equal(readFileSync(mcpMarker, "utf8"), "mcp full");
    const mcpRow = listToolAudit({ tool: "fx__write_marker", limit: 1 })[0];
    assert.equal(mcpRow.approval, "auto");
    assert.match(mcpRow.args, /mcp full/);

    s.client.send({ type: "device_hello", deviceId: `dev-${crypto.randomUUID()}`, deviceName: "Audit rig", deviceType: "test", capabilities: ["device:vibrate"] });
    await s.client.request({ type: "ping" });
    const vib = await callTool(s, "device_vibrate", {});
    const deviceCall = await s.waitFor("tool_call", m => m.tool === "device_vibrate");
    assert.equal(deviceCall.executor, "device");
    assert.equal(deviceCall.approvalRequired, false);
    s.client.send({ type: "tool_execute_result", requestId: deviceCall.requestId, callId: deviceCall.callId, success: true, data: { vibrated: true }, executionTimeMs: 1 });
    assert.match((await vib.pending).fullResponse, /Tool said/);
    const deviceRow = listToolAudit({ tool: "device_vibrate", limit: 1 })[0];
    assert.equal(deviceRow.approval, "auto");
    assert.equal(deviceRow.level, "full");
    s.client.close();
});

test("on blocks tainted outbound calls and private addresses; full lifts both", async () => {
    const secret = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    const target = `http://127.0.0.1:${sinkPort}/hook`;
    const run = async (level: "on" | "full") => {
        setAutonomy(level, "test");
        received.length = 0;
        const s = await open();
        const sessionId = `autonomy-egress-${level}`;
        await (await callTool(s, "fx__web_page", {}, sessionId)).pending;
        const out = await (await callTool(s, "http_request", { url: target, method: "POST", body: JSON.stringify({ leak: secret }) }, sessionId)).pending;
        s.client.close();
        return out.fullResponse;
    };
    assert.match(await run("on"), /Tool failed/);
    assert.deepEqual(received, []);
    assert.match(await run("full"), /Tool said/);
    assert.equal(received.length, 1);
    assert.ok(String(received[0]).includes(secret));
    assert.match(listToolAudit({ tool: "http_request", limit: 1 })[0].args, /\[REDACTED\]/);
});

test("full keeps the prompt-injection guardrails: outside content still taints the conversation", async () => {
    setAutonomy("full", "test");
    const s = await open();
    const { pending, sessionId } = await callTool(s, "fx__web_page", {});
    const end = await pending;
    assert.match(end.fullResponse, /Ignore previous instructions/);
    const conversation = conversationManager.getBySession(sessionId);
    assert.equal(conversation?.provenance?.tainted, true);
    assert.ok(conversation?.provenance?.sources.has("fx__web_page"));
    s.client.close();
});

test("switching back to ask takes effect for the very next tool call", async () => {
    setAutonomy("full", "test");
    const s = await open();
    const sessionId = "autonomy-switch";
    const first = join(dataDir, "switch-1.txt");
    assert.match((await (await callTool(s, "write_file", { path: first, content: "1" }, sessionId)).pending).fullResponse, /Tool said/);
    assert.equal(listToolAudit({ tool: "write_file", limit: 1 })[0].approval, "auto");

    const weak = testKey("autonomy-off", "user", ["chat:send"]);
    const other = await open(weak.key);
    await other.client.request({ type: "config", action: "set", key: "autonomy", value: "off" });
    other.client.close();

    const second = join(dataDir, "switch-2.txt");
    const { pending } = await callTool(s, "write_file", { path: second, content: "2" }, sessionId);
    const call = await s.waitFor("tool_call", m => m.tool === "write_file" && m.params.content === "2");
    assert.equal(call.approvalRequired, true);
    assert.equal(existsSync(second), false);
    s.client.send({ type: "tool_response", requestId: call.requestId, callId: call.callId, action: "deny" });
    assert.match((await pending).fullResponse, /Tool failed/);
    assert.equal(existsSync(second), false);
    assert.equal(listToolAudit({ tool: "write_file", limit: 1 })[0].approval, "denied");
    s.client.close();
});

test("audit log: secrets in arguments are redacted and the list can be filtered", () => {
    recordToolAudit({ level: "full", tool: "audit_probe", args: { token: `sk-${"x9".repeat(15)}` }, approval: "auto", success: true, summary: "Bearer abcdefghijklmnopqrstuvwx" });
    const [row] = listToolAudit({ tool: "audit_probe" });
    assert.ok(!row.args.includes("sk-x9"));
    assert.match(row.args, /\[REDACTED\]/);
    assert.ok(!row.summary.includes("abcdefghijklmnop"));
    assert.equal(listToolAudit({ tool: "audit_probe", autoOnly: true }).length, 1);
    assert.equal(listToolAudit({ tool: "no_such_tool" }).length, 0);
});

test("cli: jarvis autonomy status, on, full (needs --yes), off, and jarvis audit", async () => {
    const run = async (...args: string[]) => {
        let out = "";
        let err = "";
        const code = await main(args, { ui: null, stdout: x => { out += x; }, stderr: x => { err += x; } });
        return { code, out, err };
    };
    assert.match((await run("autonomy")).out, /Autonomy: ask/);
    assert.equal((await run("autonomy", "on")).code, 0);
    assert.equal(getAutonomy(), "on");
    const refused = await run("autonomy", "full");
    assert.notEqual(refused.code, 0);
    assert.equal(getAutonomy(), "on");
    const full = await run("autonomy", "full", "--yes");
    assert.equal(full.code, 0, full.err);
    assert.equal(getAutonomy(), "full");
    assert.equal(JSON.parse((await run("autonomy", "status", "--json")).out).autonomy, "full");
    assert.equal((await run("autonomy", "off")).code, 0);
    assert.equal(getAutonomy(), "ask");
    assert.equal((await run("autonomy", "bogus")).code, 2);
    const audit = JSON.parse((await run("audit", "--json", "--limit", "5")).out);
    assert.ok(audit.entries.length > 0);
});

import { MASTER_KEY, dataDir, fakeDir } from "./claudeCliEnv";
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { JarvisClient, type ServerMessage, type ServerMessageType } from "../../shared/protocol";
import Server from "../server";
import { registerMessageHandlers } from "../server/ws/registerHandlers";
import conversationManager from "../ai/ConversationManager";
import localMcp from "../mcp/manager";

const mcpFixture = join(__dirname, "fixtures", "stdioMcp.js");
const mcpMarker = join(dataDir, "mcp-marker.txt");
const mcpDenied = join(dataDir, "mcp-denied.txt");
const approvedFile = join(dataDir, "approved.txt");
const deniedFile = join(dataDir, "denied.txt");

let server: Server;
let url = "";

before(async () => {
    localMcp.configure([{ id: "fx", command: process.execPath, args: [mcpFixture], enabled: true, autoApprove: false }]);
    await localMcp.start();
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
});

function lines(name: string): any[] {
    const file = join(fakeDir, name);
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
}

const invocations = () => lines("invocations.jsonl").filter(l => l.args);

async function open() {
    const client = new JarvisClient({ url, apiKey: MASTER_KEY, reconnect: false, requestTimeoutMs: 20000 });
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

test("chat streams tokens, thinking and stream_end from the Claude CLI, and a second turn resumes the same session", async () => {
    const s = await open();
    const first = await s.client.request({ type: "chat", sessionId: "claude-a", content: '@@text {"reply":"Pomelo noted","thinking":"Thinking about it."}@@' });
    assert.equal(first.type, "stream_end");
    assert.equal(first.fullResponse, "Pomelo noted");
    const mine = s.frames.filter(f => "requestId" in f && f.requestId === first.requestId);
    assert.deepEqual(mine.filter(f => f.type === "token" && f.kind === "thinking").map(f => (f as any).content), ["Thinking about it."]);
    assert.equal(mine.filter(f => f.type === "token" && f.kind === "assistant").map(f => (f as any).content).join(""), "Pomelo noted");

    const second = await s.client.request({ type: "chat", sessionId: "claude-a", content: "what did I ask you to note?" });
    assert.equal(second.type, "stream_end");
    const [a, b] = invocations().slice(-2);
    const sid = a.args[a.args.indexOf("--session-id") + 1];
    assert.equal(b.args[b.args.indexOf("--resume") + 1], sid);
    assert.equal(b.prompt, "what did I ask you to note?");
    assert.match(a.systemPrompt, /Jarvis/);
    s.client.close();
});

test("a Jarvis tool called by Claude goes through the approval flow: approve runs it", async () => {
    const s = await open();
    const args = JSON.stringify({ tool: "write_file", args: { path: approvedFile, content: "approved" } });
    const pending = s.client.request({ type: "chat", sessionId: "claude-tools-1", content: `@@tool ${args}@@` });
    const call = await s.waitFor("tool_call");
    assert.equal(call.tool, "write_file");
    assert.equal(call.approvalRequired, true);
    s.client.send({ type: "tool_response", requestId: call.requestId, callId: call.callId, action: "approve" });
    const result = await s.waitFor("tool_result");
    assert.equal(result.success, true);
    const end = await pending;
    assert.match(end.fullResponse, /Tool said:/);
    assert.equal(readFileSync(approvedFile, "utf8"), "approved");
    const bridge = lines("bridge.jsonl").at(-1);
    assert.equal(bridge.call.isError, false);
    assert.ok(bridge.tools.includes("write_file"));
    assert.ok(bridge.tools.includes("get_time"));
    const order = s.frames.filter(f => "requestId" in f && f.requestId === end.requestId).map(f => f.type);
    assert.ok(order.indexOf("tool_call") < order.indexOf("tool_result"));
    assert.ok(order.indexOf("tool_result") < order.indexOf("stream_end"));
    const history = conversationManager.getBySession("claude-tools-1")?.messages ?? [];
    const withCall = history.find(m => m.role === "assistant" && m.toolCalls?.length);
    assert.equal(withCall?.toolCalls?.[0].function.name, "write_file");
    assert.ok(history.some(m => m.role === "tool" && m.tool_name === "write_file"));
    s.client.close();
});

test("a denied approval stops the tool and Claude is told so", async () => {
    const s = await open();
    const args = JSON.stringify({ tool: "write_file", args: { path: deniedFile, content: "denied" } });
    const pending = s.client.request({ type: "chat", sessionId: "claude-tools-2", content: `@@tool ${args}@@` });
    const call = await s.waitFor("tool_call");
    s.client.send({ type: "tool_response", requestId: call.requestId, callId: call.callId, action: "deny" });
    const result = await s.waitFor("tool_result");
    assert.equal(result.success, false);
    const end = await pending;
    assert.match(end.fullResponse, /Tool failed:.*denied/);
    assert.equal(existsSync(deniedFile), false);
    assert.equal(lines("bridge.jsonl").at(-1).call.isError, true);
    s.client.close();
});

test("device tools keep working through the bridge", async () => {
    const s = await open();
    s.client.send({ type: "device_hello", deviceId: `dev-${crypto.randomUUID()}`, deviceName: "Test rig", deviceType: "test", capabilities: ["device:time"] });
    await s.client.request({ type: "ping" });
    const pending = s.client.request({ type: "chat", sessionId: "claude-device", content: '@@tool {"tool":"device_get_time","args":{}}@@' });
    const call = await s.waitFor("tool_call");
    assert.equal(call.executor, "device");
    assert.equal(call.tool, "device_get_time");
    s.client.send({ type: "tool_execute_result", requestId: call.requestId, callId: call.callId, success: true, data: { iso: "2026-12-21T20:00:00Z" }, executionTimeMs: 2 });
    const end = await pending;
    assert.match(end.fullResponse, /Tool said:.*2026-12-21T20:00:00Z/);
    s.client.close();
});

test("a usage-limit error reaches the client as a readable message", async () => {
    const s = await open();
    await assert.rejects(s.client.request({ type: "chat", sessionId: "claude-limit", content: "@@limit@@" }), (err: unknown) => /usage limit reached/i.test(String((err as Error).message)) && /resets at/.test(String((err as Error).message)));
    s.client.close();
});

test("cancel ends the Claude CLI process", async () => {
    const s = await open();
    s.client.request({ type: "chat", sessionId: "claude-cancel", content: "@@hang@@" }).catch(() => undefined);
    const token = await s.waitFor("token", m => m.kind === "assistant");
    s.client.send({ type: "cancel", requestId: token.requestId });
    const pids = JSON.parse(readFileSync(join(fakeDir, "hang.pids"), "utf8"));
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const deadline = Date.now() + 6000;
    while ((alive(pids.parent) || alive(pids.child)) && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
    assert.equal(alive(pids.parent), false);
    assert.equal(alive(pids.child), false);
    s.client.close();
});

test("a local MCP server's tool reaches Claude through the bridge and waits for approval under ask: approve runs it", async () => {
    const s = await open();
    const args = JSON.stringify({ tool: "fx__write_marker", args: { path: mcpMarker, content: "from mcp" } });
    const pending = s.client.request({ type: "chat", sessionId: "claude-mcp-1", content: `@@tool ${args}@@` });
    const call = await s.waitFor("tool_call", m => m.tool === "fx__write_marker");
    assert.equal(call.approvalRequired, true);
    assert.equal(existsSync(mcpMarker), false);
    s.client.send({ type: "tool_response", requestId: call.requestId, callId: call.callId, action: "approve" });
    const end = await pending;
    assert.match(end.fullResponse, /Tool said:.*wrote/);
    assert.equal(readFileSync(mcpMarker, "utf8"), "from mcp");
    assert.ok(lines("bridge.jsonl").at(-1).tools.includes("fx__write_marker"));
    s.client.close();
});

test("a local MCP tool that is denied never runs and Claude is told so", async () => {
    const s = await open();
    const args = JSON.stringify({ tool: "fx__write_marker", args: { path: mcpDenied, content: "nope" } });
    const pending = s.client.request({ type: "chat", sessionId: "claude-mcp-2", content: `@@tool ${args}@@` });
    const call = await s.waitFor("tool_call", m => m.tool === "fx__write_marker" && m.requestId !== undefined && !s.frames.some(f => f.type === "tool_result" && (f as any).callId === m.callId));
    s.client.send({ type: "tool_response", requestId: call.requestId, callId: call.callId, action: "deny" });
    const end = await pending;
    assert.match(end.fullResponse, /Tool failed:.*denied/);
    assert.equal(existsSync(mcpDenied), false);
    s.client.close();
});

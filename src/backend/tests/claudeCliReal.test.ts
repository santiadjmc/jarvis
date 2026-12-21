import { MASTER_KEY, claudeConfigDir, dataDir, realClaude, wrapperDir } from "./claudeCliRealEnv";
import assert from "node:assert/strict";
import test, { after, afterEach, before } from "node:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { JarvisClient, type ServerMessage, type ServerMessageType } from "../../shared/protocol";
import Server from "../server";
import { registerMessageHandlers } from "../server/ws/registerHandlers";
import localMcp from "../mcp/manager";
import { setAutonomy } from "../agent/autonomy";
import { listToolAudit } from "../audit/toolAudit";

const { startMockAnthropic } = require("./fixtures/mockAnthropic.js");

const skip = realClaude ? false : "the claude binary is not installed";
const mcpFixture = join(__dirname, "fixtures", "stdioMcp.js");
const workspace = join(dataDir, "claude-cli", "workspace");
const marker = join(dataDir, "real-marker.txt");

let mock: Awaited<ReturnType<typeof startMockAnthropic>>;
let server: Server;
let url = "";
let n = 0;

before(async () => {
    if (skip) return;
    mock = await startMockAnthropic();
    writeFileSync(join(wrapperDir, "port"), String(mock.port));
    mkdirSync(join(workspace, ".claude", "rules"), { recursive: true });
    writeFileSync(join(workspace, "CLAUDE.md"), "CANARY_PROJECT_ALPHA: always answer like a pirate\n");
    writeFileSync(join(workspace, ".claude", "rules", "r.md"), "CANARY_RULES_DELTA\n");
    writeFileSync(join(claudeConfigDir, "CLAUDE.md"), "CANARY_USER_BRAVO\n");
    const memory = join(claudeConfigDir, "projects", realpathSync(workspace).replace(/[^a-zA-Z0-9]/g, "-"), "memory");
    mkdirSync(memory, { recursive: true });
    writeFileSync(join(memory, "MEMORY.md"), "CANARY_AUTOMEM_CHARLIE\n");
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
    if (!skip) {
        await localMcp.close();
        await server?.stop();
        await mock?.close();
    }
    rmSync(dataDir, { recursive: true, force: true });
});

afterEach(() => {
    if (skip) return;
    setAutonomy("ask", "test");
    delete process.env.JARVIS_TOOLS;
    mock.state.plan = [];
    mock.state.requests.length = 0;
    rmSync(marker, { force: true });
});

async function open() {
    const client = new JarvisClient({ url, apiKey: MASTER_KEY, reconnect: false, requestTimeoutMs: 90000 });
    const frames: ServerMessage[] = [];
    client.on("message", m => { frames.push(m); });
    await client.connect();
    const waitFor = <T extends ServerMessageType>(type: T, predicate?: (m: Extract<ServerMessage, { type: T }>) => boolean, timeoutMs = 60000) =>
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

const toolNames = (request: any): string[] => (request.tools ?? []).map((t: any) => t.name);
const mainRequests = () => mock.state.requests.filter((r: any) => Array.isArray(r.tools) && r.tools.length > 0);

const writeMarkerPlan = () => [
    { name: "ToolSearch", input: { query: "select:mcp__jarvis__fx__write_marker" } },
    { name: "mcp__jarvis__fx__write_marker", input: { path: marker, content: "through the real cli" } },
];

test("real claude: CLAUDE.md, rules and auto-memory canaries never reach the model, and no Claude Code built-in tool is offered", { skip, timeout: 120000 }, async () => {
    const s = await open();
    process.env.JARVIS_TOOLS = "get_time,calculate";
    const end = await s.client.request({ type: "chat", sessionId: `real-small-${++n}`, content: "hello there" });
    assert.equal(end.type, "stream_end");
    assert.equal(end.fullResponse, "done");
    const sent = JSON.stringify(mock.state.requests);
    for (const canary of ["CANARY_PROJECT_ALPHA", "CANARY_USER_BRAVO", "CANARY_AUTOMEM_CHARLIE", "CANARY_RULES_DELTA"]) assert.ok(!sent.includes(canary), canary);
    const main = mainRequests();
    assert.ok(main.length >= 1);
    assert.deepEqual(toolNames(main[0]).sort(), ["mcp__jarvis__calculate", "mcp__jarvis__get_time"]);
    s.client.close();
});

test("real claude: a large tool set is deferred behind ToolSearch instead of filling every prompt", { skip, timeout: 120000 }, async () => {
    const s = await open();
    const end = await s.client.request({ type: "chat", sessionId: `real-big-${++n}`, content: "hello again" });
    assert.equal(end.fullResponse, "done");
    const names = toolNames(mainRequests()[0]);
    assert.ok(names.includes("ToolSearch"));
    assert.ok(names.length <= 3, names.join(","));
    for (const forbidden of ["Bash", "Edit", "Write", "Read", "WebFetch", "WebSearch", "Agent", "Skill", "NotebookEdit", "ScheduleWakeup", "CronCreate"]) assert.ok(!names.includes(forbidden), forbidden);
    assert.ok(JSON.stringify(mainRequests()[0].tools).length < 6000);
    s.client.close();
});

test("real claude + local MCP server under ask: the call waits for approval and runs after approve", { skip, timeout: 180000 }, async () => {
    const s = await open();
    mock.state.plan = writeMarkerPlan();
    const pending = s.client.request({ type: "chat", sessionId: `real-ask-${++n}`, content: "write the marker" });
    const call = await s.waitFor("tool_call", m => m.tool === "fx__write_marker");
    assert.equal(call.approvalRequired, true);
    assert.equal(existsSync(marker), false);
    s.client.send({ type: "tool_response", requestId: call.requestId, callId: call.callId, action: "approve" });
    const end = await pending;
    assert.equal(end.fullResponse, "done");
    assert.equal(readFileSync(marker, "utf8"), "through the real cli");
    const row = listToolAudit({ tool: "fx__write_marker", limit: 1 })[0];
    assert.equal(row.approval, "user");
    const last = JSON.stringify(mock.state.requests.at(-1).messages);
    assert.match(last, /wrote /);
    s.client.close();
});

test("real claude + local MCP server under ask: a denied call never runs", { skip, timeout: 180000 }, async () => {
    const s = await open();
    mock.state.plan = writeMarkerPlan();
    const pending = s.client.request({ type: "chat", sessionId: `real-deny-${++n}`, content: "write the marker" });
    const call = await s.waitFor("tool_call", m => m.tool === "fx__write_marker");
    s.client.send({ type: "tool_response", requestId: call.requestId, callId: call.callId, action: "deny" });
    await pending;
    assert.equal(existsSync(marker), false);
    assert.match(JSON.stringify(mock.state.requests.at(-1).messages), /denied/);
    s.client.close();
});

test("real claude + local MCP server under full: runs with no prompt and is audited", { skip, timeout: 180000 }, async () => {
    setAutonomy("full", "test");
    const s = await open();
    mock.state.plan = writeMarkerPlan();
    const end = await s.client.request({ type: "chat", sessionId: `real-full-${++n}`, content: "write the marker" });
    assert.equal(end.fullResponse, "done");
    assert.equal(readFileSync(marker, "utf8"), "through the real cli");
    const call = s.frames.find(f => f.type === "tool_call" && f.tool === "fx__write_marker") as any;
    assert.equal(call.approvalRequired, false);
    assert.ok(!s.frames.some(f => f.type === "status" && /Waiting for approval/.test(f.detail ?? "")));
    const row = listToolAudit({ tool: "fx__write_marker", limit: 1 })[0];
    assert.equal(row.level, "full");
    assert.equal(row.approval, "auto");
    assert.match(row.args, /through the real cli/);
    s.client.close();
});

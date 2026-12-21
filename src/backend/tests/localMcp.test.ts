import "./isolateDataDir";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig, isLocalMcpUrl } from "../config/schema";
import { LocalMcpManager, safeToolName } from "../mcp/manager";
import toolRegistry from "../tools/registry";
import { isTaintingResult } from "../utils/provenance";
import { main } from "../../cli";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const fixture = join(__dirname, "fixtures", "stdioMcp.js");
const root = mkdtempSync(join(tmpdir(), "jarvis-mcp-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

const base = { version: 1, providers: [], roles: {} } as const;
const ctx = { clientId: "t", requestId: "r" };

test("config: an MCP server is either a stdio command or a loopback URL, nothing else", () => {
    assert.doesNotThrow(() => validateConfig({ ...base, mcpServers: [{ id: "fs", command: "node", args: ["x.js"] }] }));
    assert.doesNotThrow(() => validateConfig({ ...base, mcpServers: [{ id: "web", url: "http://127.0.0.1:8123/mcp" }] }));
    assert.doesNotThrow(() => validateConfig({ ...base, mcpServers: [{ id: "web", url: "http://localhost:8123/mcp" }] }));
    assert.doesNotThrow(() => validateConfig({ ...base, mcpServers: [{ id: "web", url: "http://[::1]:8123/mcp" }] }));
    for (const url of ["https://example.com/mcp", "http://192.168.1.5:8000/mcp", "http://127.0.0.1.evil.com/mcp", "http://localhost.evil.com/mcp", "ftp://127.0.0.1/x", "http://0.0.0.0:1/mcp", "http://user@evil.com@127.0.0.1/"]) {
        assert.equal(isLocalMcpUrl(url), false, url);
        assert.throws(() => validateConfig({ ...base, mcpServers: [{ id: "web", url }] }), /local|exactly one/, url);
    }
    assert.throws(() => validateConfig({ ...base, mcpServers: [{ id: "x" }] }), /exactly one of command/);
    assert.throws(() => validateConfig({ ...base, mcpServers: [{ id: "x", command: "a", url: "http://127.0.0.1:1/" }] }), /exactly one of command/);
    assert.throws(() => validateConfig({ ...base, mcpServers: [{ id: "a_b", command: "a" }] }), /lowercase/);
    assert.throws(() => validateConfig({ ...base, mcpServers: [{ id: "a", command: "a" }, { id: "a", command: "b" }] }), /duplicate mcp server id/);
    assert.throws(() => validateConfig({ ...base, mcpServers: [{ id: "u", url: "http://127.0.0.1:1/", args: ["x"] }] }), /only apply to stdio/);
    assert.deepEqual(validateConfig(base).mcpServers, []);
});

test("manager: tools of a stdio server are re-exposed under <server>__<tool> and run through the registry", async () => {
    const m = new LocalMcpManager();
    m.configure([{ id: "fx", command: process.execPath, args: [fixture], enabled: true, autoApprove: false }]);
    try {
        await m.start();
        assert.equal(m.status()[0].state, "connected");
        const names = toolRegistry.list().filter(n => n.startsWith("fx__"));
        assert.deepEqual(names, ["fx__echo", "fx__fail", "fx__web_page", "fx__write_marker"]);
        const spec = toolRegistry.get("fx__echo")!;
        assert.equal(spec.category, "mcp");
        assert.equal(spec.requiresApproval, true);
        assert.match(spec.description, /MCP server fx/);
        assert.ok(toolRegistry.defsForOllama().some(d => d.function.name === "fx__echo" && d.function.parameters.type === "object"));
        const ok = await toolRegistry.execute("fx__echo", { text: "hello" }, ctx);
        assert.equal(ok.success, true);
        assert.equal(ok.data, "echo:hello");
        const bad = await toolRegistry.execute("fx__fail", {}, ctx);
        assert.equal(bad.success, false);
        assert.match(bad.error ?? "", /boom/);
        const marker = join(root, "marker.txt");
        await toolRegistry.execute("fx__write_marker", { path: marker, content: "x" }, ctx);
        assert.equal(readFileSync(marker, "utf8"), "x");
    } finally {
        await m.close();
    }
    assert.ok(!toolRegistry.list().some(n => n.startsWith("fx__")));
});

test("manager: autoApprove skips the approval prompt, a disabled server contributes nothing, a broken one is reported", async () => {
    const m = new LocalMcpManager();
    m.configure([
        { id: "trusted", command: process.execPath, args: [fixture], enabled: true, autoApprove: true },
        { id: "off", command: process.execPath, args: [fixture], enabled: false, autoApprove: false },
        { id: "broken", command: join(root, "does-not-exist"), enabled: true, autoApprove: false },
    ]);
    try {
        await m.start();
        const byId = Object.fromEntries(m.status().map(s => [s.id, s]));
        assert.equal(byId.trusted.state, "connected");
        assert.equal(byId.off.state, "disabled");
        assert.equal(byId.broken.state, "failed");
        assert.ok(byId.broken.error);
        assert.equal(toolRegistry.get("trusted__echo")?.requiresApproval, false);
        assert.equal(toolRegistry.get("off__echo"), undefined);
        assert.equal(toolRegistry.isSafeForAutonomousRun("trusted__echo"), true);
    } finally {
        await m.close();
    }
});

test("manager: output from MCP tools counts as untrusted external content", async () => {
    const m = new LocalMcpManager();
    m.configure([{ id: "fx", command: process.execPath, args: [fixture], enabled: true, autoApprove: true }]);
    try {
        await m.start();
        const page = await toolRegistry.execute("fx__web_page", {}, ctx);
        assert.equal(isTaintingResult("fx__web_page", page), true);
        assert.equal(isTaintingResult("get_time", { success: true, data: "x" }), false);
    } finally {
        await m.close();
    }
    assert.equal(isTaintingResult("fx__web_page", { success: true, data: "x" }), false);
});

test("safeToolName keeps provider-safe names within 64 characters", () => {
    assert.equal(safeToolName("fs", "read file"), "fs__read_file");
    assert.equal(safeToolName("fs", "x".repeat(100)).length, 64);
});

test("cli: jarvis mcp add, list, test and remove manage the config", async () => {
    const dir = mkdtempSync(join(root, "cli-"));
    const flags = ["--config", join(dir, "jarvis.config.json"), "--env", join(dir, ".env"), "--no-backup"];
    const run = async (...args: string[]) => {
        let out = "";
        let err = "";
        const code = await main([...args, ...flags], { ui: null, stdout: x => { out += x; }, stderr: x => { err += x; } });
        return { code, out, err };
    };
    const empty = await run("mcp", "list");
    assert.equal(empty.code, 0);
    assert.match(empty.out, /No local MCP servers/);

    const added = await run("mcp", "add", "fx", "--command", process.execPath, "--args", fixture);
    assert.equal(added.code, 0, added.err);
    assert.ok(existsSync(join(dir, "jarvis.config.json")));
    const listed = JSON.parse((await run("mcp", "list", "--json")).out);
    assert.equal(listed.servers[0].id, "fx");
    assert.equal(listed.servers[0].autoApprove, false);

    const tested = await run("mcp", "test", "fx");
    assert.equal(tested.code, 0, tested.out + tested.err);
    assert.match(tested.out, /✔ fx: 4 tools/);

    const remote = await run("mcp", "add", "evil", "--url", "https://example.com/mcp");
    assert.notEqual(remote.code, 0);
    assert.match(remote.err, /local|exactly one/);

    const dup = await run("mcp", "add", "fx", "--command", "x");
    assert.notEqual(dup.code, 0);

    const broken = await run("mcp", "add", "bad", "--command", join(dir, "nope"));
    assert.equal(broken.code, 0);
    assert.equal((await run("mcp", "test", "bad")).code, 1);

    const removed = await run("mcp", "remove", "fx", "--yes");
    assert.equal(removed.code, 0);
    assert.deepEqual(JSON.parse((await run("mcp", "list", "--json")).out).servers.map((s: any) => s.id), ["bad"]);
});

test("manager: a loopback HTTP MCP server works too, and redirects away from loopback are refused", async () => {
    const http = createServer(async (req, res) => {
        if (req.url === "/redirect") { res.writeHead(302, { location: "http://example.com/mcp" }).end(); return; }
        const server = new McpServer({ name: "http-fixture", version: "1" });
        server.registerTool("ping", { description: "Reply pong", inputSchema: { word: z.string() } }, async ({ word }) => ({ content: [{ type: "text", text: `pong:${word}` }] }));
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => { void transport.close(); void server.close(); });
        await server.connect(transport);
        await transport.handleRequest(req, res);
    });
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    const port = (http.address() as AddressInfo).port;
    const m = new LocalMcpManager();
    m.configure([
        { id: "web", url: `http://127.0.0.1:${port}/mcp`, enabled: true, autoApprove: true },
        { id: "hop", url: `http://127.0.0.1:${port}/redirect`, enabled: true, autoApprove: true },
    ]);
    try {
        await m.start();
        const byId = Object.fromEntries(m.status().map(x => [x.id, x]));
        assert.equal(byId.web.state, "connected");
        assert.deepEqual(byId.web.tools, ["web__ping"]);
        assert.equal(byId.hop.state, "failed");
        const out = await toolRegistry.execute("web__ping", { word: "a" }, ctx);
        assert.equal(out.data, "pong:a");
    } finally {
        await m.close();
        await new Promise<void>(resolve => http.close(() => resolve()));
    }
});

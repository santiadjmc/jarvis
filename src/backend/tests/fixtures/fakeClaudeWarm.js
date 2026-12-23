#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const http = require("http");
const readline = require("readline");

const args = process.argv.slice(2);
const dir = process.env.FAKE_DIR;
const valueOf = flag => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
};
const append = (name, obj) => fs.appendFileSync(path.join(dir, name), `${JSON.stringify(obj)}\n`);
const emit = obj => process.stdout.write(`${JSON.stringify(obj)}\n`);
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (args[0] === "--version") {
    console.log("9.9.9 (Claude Code)");
    process.exit(0);
}

const usage = (i, o) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
const sessionId = valueOf("--session-id") || valueOf("--resume") || `ephemeral-${process.pid}`;
const mcpArg = valueOf("--mcp-config");
const promptFile = valueOf("--system-prompt-file");
const resumed = valueOf("--resume");

function rpc(config, method, params, id) {
    const server = config.mcpServers.jarvis;
    const url = new URL(server.url);
    const body = JSON.stringify({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, params });
    return new Promise((resolve, reject) => {
        const req = http.request({ host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...server.headers } }, res => {
            let text = "";
            res.on("data", d => { text += d; });
            res.on("end", () => resolve(text ? JSON.parse(text) : undefined));
        });
        req.on("error", reject);
        req.end(body);
    });
}

function streamText(parts, messageId) {
    emit({ type: "stream_event", event: { type: "message_start", message: { id: messageId, role: "assistant", content: [], usage: usage(11, 1) } }, session_id: sessionId, parent_tool_use_id: null });
    emit({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, session_id: sessionId, parent_tool_use_id: null });
    for (const part of parts) emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: part } }, session_id: sessionId, parent_tool_use_id: null });
    emit({ type: "stream_event", event: { type: "content_block_stop", index: 0 }, session_id: sessionId, parent_tool_use_id: null });
    emit({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: usage(11, 7) }, session_id: sessionId, parent_tool_use_id: null });
    emit({ type: "assistant", message: { id: messageId, model: "fake-model", role: "assistant", content: [{ type: "text", text: parts.join("") }], usage: usage(11, 7) }, session_id: sessionId, parent_tool_use_id: null });
}

const finish = text => emit({ type: "result", subtype: "success", is_error: false, result: text, stop_reason: "end_turn", session_id: sessionId, usage: usage(11, 7) });

append("spawns.jsonl", { pid: process.pid, args, systemPrompt: promptFile ? fs.readFileSync(promptFile, "utf8") : null, resumed: !!resumed, start: Date.now() });
fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
if (valueOf("--session-id")) {
    fs.writeFileSync(path.join(dir, "sessions", sessionId), "1");
    const configDir = process.env.CLAUDE_CONFIG_DIR;
    if (configDir) {
        const projectDir = path.join(configDir, "projects", fs.realpathSync(process.cwd()).replace(/[^a-zA-Z0-9]/g, "-"));
        fs.mkdirSync(projectDir, { recursive: true });
        fs.writeFileSync(path.join(projectDir, `${sessionId}.jsonl`), "{}\n");
    }
}
emit({ type: "system", subtype: "init", session_id: sessionId, tools: [], model: valueOf("--model") || "default", mcp_servers: [], cwd: process.cwd() });

let turn = 0;
let chain = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
    chain = chain.then(async () => {
        let content = [];
        try { content = JSON.parse(line).message.content; } catch { return; }
        const prompt = content.filter(b => b.type === "text").map(b => b.text).join("\n");
        const marker = /@@(\w+)(?: (\{.*?\}))?@@/.exec(prompt);
        const scenario = marker ? marker[1] : "text";
        const params = marker && marker[2] ? JSON.parse(marker[2]) : {};
        turn++;
        append("turns.jsonl", { pid: process.pid, turn, prompt });
        if (scenario === "die") process.exit(2);
        if (scenario === "dieonce" && !fs.existsSync(path.join(dir, "died"))) {
            fs.writeFileSync(path.join(dir, "died"), "1");
            process.exit(2);
        }
        if (scenario === "slow") await sleep(params.ms || 300);
        if (scenario === "tool") {
            const config = JSON.parse(mcpArg);
            streamText(["Checking. "], `msg_t${turn}_1`);
            await rpc(config, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } }, 1);
            const call = await rpc(config, "tools/call", { name: params.tool, arguments: params.args || {} }, 3);
            const text = call.result.content.map(c => c.text).join("");
            streamText(["Tool said: ", text.slice(0, 200)], `msg_t${turn}_2`);
            finish(text);
            return;
        }
        const reply = params.reply || `pid ${process.pid} turn ${turn}`;
        streamText(reply.length > 6 ? [reply.slice(0, 6), reply.slice(6)] : [reply], `msg_t${turn}`);
        finish(reply);
    });
});
rl.on("close", () => process.exit(0));

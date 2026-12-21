#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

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
    console.log(`${process.env.FAKE_VERSION || "9.9.9"} (Claude Code)`);
    process.exit(0);
}
if (args[0] === "auth") {
    const loggedIn = process.env.FAKE_LOGGED_IN !== "0";
    console.log(JSON.stringify({ loggedIn, authMethod: "claude.ai", subscriptionType: "max" }));
    process.exit(loggedIn ? 0 : 1);
}

function rpc(config, method, params, id) {
    const server = config.mcpServers.jarvis;
    const url = new URL(server.url);
    const body = JSON.stringify({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, params });
    return new Promise((resolve, reject) => {
        const req = http.request({ host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...server.headers } }, res => {
            let text = "";
            res.on("data", d => { text += d; });
            res.on("end", () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : undefined }));
        });
        req.on("error", reject);
        req.end(body);
    });
}

function usage(input, output) {
    return { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
}

function streamText(sessionId, parts, thinking, messageId) {
    emit({ type: "stream_event", event: { type: "message_start", message: { id: messageId, role: "assistant", content: [], usage: usage(11, 1) } }, session_id: sessionId, parent_tool_use_id: null });
    let index = 0;
    if (thinking) {
        emit({ type: "stream_event", event: { type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } }, session_id: sessionId, parent_tool_use_id: null });
        emit({ type: "stream_event", event: { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking } }, session_id: sessionId, parent_tool_use_id: null });
        emit({ type: "stream_event", event: { type: "content_block_stop", index }, session_id: sessionId, parent_tool_use_id: null });
        index++;
    }
    emit({ type: "stream_event", event: { type: "content_block_start", index, content_block: { type: "text", text: "" } }, session_id: sessionId, parent_tool_use_id: null });
    for (const part of parts) emit({ type: "stream_event", event: { type: "content_block_delta", index, delta: { type: "text_delta", text: part } }, session_id: sessionId, parent_tool_use_id: null });
    emit({ type: "stream_event", event: { type: "content_block_stop", index }, session_id: sessionId, parent_tool_use_id: null });
    emit({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: usage(11, 7) }, session_id: sessionId, parent_tool_use_id: null });
    emit({ type: "stream_event", event: { type: "message_stop" }, session_id: sessionId, parent_tool_use_id: null });
    emit({ type: "assistant", message: { id: messageId, model: "fake-model", role: "assistant", content: [{ type: "text", text: parts.join("") }], usage: usage(11, 7) }, session_id: sessionId, parent_tool_use_id: null });
}

function finish(sessionId, text) {
    emit({ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 1798005600, rateLimitType: "five_hour" }, session_id: sessionId });
    emit({ type: "result", subtype: "success", is_error: false, result: text, stop_reason: "end_turn", session_id: sessionId, usage: usage(11, 7) });
}

async function main() {
    let stdin = "";
    for await (const chunk of process.stdin) stdin += chunk;
    let content = [];
    try { content = JSON.parse(stdin.trim().split("\n")[0]).message.content; } catch { content = []; }
    const prompt = content.filter(b => b.type === "text").map(b => b.text).join("\n");
    const images = content.filter(b => b.type === "image").length;
    const marker = /@@(\w+)(?: (\{.*?\}))?@@/.exec(prompt);
    const scenario = marker ? marker[1] : "text";
    const params = marker && marker[2] ? JSON.parse(marker[2]) : {};
    const sessionArg = valueOf("--session-id");
    const resumeArg = valueOf("--resume");
    const sessionId = sessionArg || resumeArg || `ephemeral-${process.pid}`;
    const promptFile = valueOf("--system-prompt-file");
    const mcpArg = valueOf("--mcp-config");
    append("invocations.jsonl", {
        args,
        prompt,
        images,
        pid: process.pid,
        systemPrompt: promptFile ? fs.readFileSync(promptFile, "utf8") : null,
        mcp: mcpArg ? JSON.parse(mcpArg) : null,
        cwd: process.cwd(),
        envKeys: Object.keys(process.env),
        env: process.env,
        start: Date.now(),
    });

    const sessions = path.join(dir, "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    if (resumeArg) {
        if (!fs.existsSync(path.join(sessions, resumeArg))) {
            process.stdout.write(`No conversation found with session ID: ${resumeArg}\n`);
            emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: [`No conversation found with session ID: ${resumeArg}`], session_id: resumeArg, usage: usage(0, 0) });
            process.exit(1);
        }
    } else if (sessionArg) {
        fs.writeFileSync(path.join(sessions, sessionArg), "1");
        const configDir = process.env.CLAUDE_CONFIG_DIR;
        if (configDir) {
            const projectDir = path.join(configDir, "projects", fs.realpathSync(process.cwd()).replace(/[^a-zA-Z0-9]/g, "-"));
            fs.mkdirSync(projectDir, { recursive: true });
            fs.writeFileSync(path.join(projectDir, `${sessionArg}.jsonl`), "{}\n");
        }
    }

    const tools = (valueOf("--tools") || "").split(",").filter(Boolean);
    emit({ type: "system", subtype: "init", session_id: sessionId, tools, model: valueOf("--model") || "default", mcp_servers: [], cwd: process.cwd() });

    if (scenario === "limit") {
        emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1798005600, rateLimitType: "five_hour" }, session_id: sessionId });
        emit({ type: "assistant", message: { id: "synthetic", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "Claude AI usage limit reached|1798005600" }] }, session_id: sessionId });
        emit({ type: "result", subtype: "success", is_error: true, result: "Claude AI usage limit reached|1798005600", session_id: sessionId, usage: usage(0, 0) });
        process.exit(1);
    }
    if (scenario === "notloggedin") {
        emit({ type: "assistant", message: { id: "synthetic", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "Not logged in · Please run /login" }] }, session_id: sessionId });
        emit({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login", session_id: sessionId, usage: usage(0, 0) });
        process.exit(1);
    }
    if (scenario === "crash") {
        process.stderr.write("boom: something odd happened\n");
        process.exit(3);
    }
    if (scenario === "hang") {
        const child = spawn("sleep", ["300"], { stdio: "ignore" });
        fs.writeFileSync(path.join(dir, "hang.pids"), JSON.stringify({ parent: process.pid, child: child.pid }));
        streamText(sessionId, ["partial"], undefined, "msg_hang");
        await sleep(300000);
        process.exit(0);
    }
    if (scenario === "slow") {
        await sleep(params.ms || 300);
        append("invocations.jsonl", { end: Date.now(), pid: process.pid });
    }
    if (scenario === "tool") {
        const config = JSON.parse(mcpArg);
        streamText(sessionId, ["Checking. "], undefined, "msg_tool_1");
        const init = await rpc(config, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } }, 1);
        await rpc(config, "notifications/initialized", {});
        const list = await rpc(config, "tools/list", {}, 2);
        const call = await rpc(config, "tools/call", { name: params.tool, arguments: params.args || {} }, 3);
        append("bridge.jsonl", { init: init.body.result.serverInfo, tools: list.body.result.tools.map(t => t.name), call: call.body.result });
        const text = call.body.result.content.map(c => c.text).join("");
        streamText(sessionId, [call.body.result.isError ? "Tool failed: " : "Tool said: ", text.slice(0, 200)], undefined, "msg_tool_2");
        finish(sessionId, text);
        process.exit(0);
    }
    if (scenario === "toollimit") {
        const config = JSON.parse(mcpArg);
        await rpc(config, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } }, 1);
        await rpc(config, "tools/call", { name: params.tool, arguments: params.args || {} }, 2);
        emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1798005600, rateLimitType: "five_hour" }, session_id: sessionId });
        emit({ type: "assistant", message: { id: "synthetic", model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "Claude AI usage limit reached|1798005600" }] }, session_id: sessionId });
        emit({ type: "result", subtype: "success", is_error: true, result: "Claude AI usage limit reached|1798005600", session_id: sessionId, usage: usage(0, 0) });
        process.exit(1);
    }
    if (scenario === "silent") {
        await sleep(300000);
        process.exit(0);
    }
    if (scenario === "bigline") {
        process.stdout.write("x".repeat(params.bytes || 2000000));
        await sleep(300000);
        process.exit(0);
    }
    if (scenario === "flood") {
        const line = JSON.stringify({ type: "noise", pad: "y".repeat(10000) });
        for (let i = 0; i < (params.lines || 400); i++) process.stdout.write(`${line}\n`);
        await sleep(300000);
        process.exit(0);
    }
    if (scenario === "badauth") {
        const config = JSON.parse(mcpArg);
        const bad = JSON.parse(JSON.stringify(config));
        bad.mcpServers.jarvis.headers.Authorization = `Bearer ${"0".repeat(64)}`;
        const res = await rpc(bad, "tools/list", {}, 1);
        streamText(sessionId, [`status ${res.status}`], undefined, "msg_bad");
        finish(sessionId, "done");
        process.exit(0);
    }

    const reply = params.reply || `echo:${prompt.replace(/\s+/g, " ").slice(0, 400)}`;
    const parts = reply.length > 6 ? [reply.slice(0, 6), reply.slice(6)] : [reply];
    streamText(sessionId, parts, params.thinking, "msg_text");
    finish(sessionId, reply);
    process.exit(0);
}

main();

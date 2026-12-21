const http = require("http");

function sse(res, events) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [name, data] of events) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    res.end();
}

function textEvents(model, text) {
    return [
        ["message_start", { type: "message_start", message: { id: "msg_mock", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }],
        ["message_stop", { type: "message_stop" }],
    ];
}

function toolEvents(model, name, input, id) {
    return [
        ["message_start", { type: "message_start", message: { id: "msg_mock", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } }],
        ["message_stop", { type: "message_stop" }],
    ];
}

function countToolResults(messages) {
    let n = 0;
    for (const m of messages || []) {
        if (Array.isArray(m.content)) for (const block of m.content) if (block && block.type === "tool_result") n++;
    }
    return n;
}

function startMockAnthropic() {
    const state = { requests: [], plan: [], finalText: "done" };
    const server = http.createServer((req, res) => {
        let raw = "";
        req.on("data", c => { raw += c; });
        req.on("end", () => {
            if (req.method === "POST" && req.url.startsWith("/v1/messages")) {
                let body = {};
                try { body = JSON.parse(raw); } catch { body = {}; }
                state.requests.push(body);
                const main = Array.isArray(body.tools) && body.tools.length > 0;
                const done = countToolResults(body.messages);
                if (main && done < state.plan.length) {
                    const step = state.plan[done];
                    return sse(res, toolEvents(body.model, step.name, step.input || {}, `toolu_mock_${done}`));
                }
                return sse(res, textEvents(body.model, main ? state.finalText : "ok"));
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
        });
    });
    return new Promise(resolve => {
        server.listen(0, "127.0.0.1", () => resolve({
            port: server.address().port,
            state,
            close: () => new Promise(r => server.close(() => r())),
        }));
    });
}

module.exports = { startMockAnthropic };

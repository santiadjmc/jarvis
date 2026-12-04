import assert from "node:assert/strict";
import test from "node:test";
import type { OllamaChatOptions } from "../types/ai";
import { AnthropicAdapter, redactSecrets, normalizeStopReason, toAnthropicMessages, toAnthropicTools } from "../ai/providers/anthropic";
import { OpenAIAdapter, classifyOpenAIModel } from "../ai/providers/openai";
import { OpenAICompatibleAdapter, parseOpenAIModels } from "../ai/providers/openaiCompatible";
import { createAdapter, resolveApiKey } from "../ai/providers/factory";
import { UnsupportedOperationError, type FetchLike } from "../ai/providers/types";

interface Call { url: string; method: string; headers: Record<string, string>; body: any }

/** Injected fetch: records requests, replies with queued bodies (string => SSE/text, object => JSON). */
function stubFetch(replies: Array<unknown | ((c: Call) => Response)>): { fetchImpl: FetchLike; calls: Call[] } {
    const calls: Call[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
        const call: Call = { url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined };
        calls.push(call);
        const r = replies.shift();
        if (typeof r === "function") return (r as any)(call);
        if (typeof r === "string") return new Response(chunked(r), { status: 200, headers: { "Content-Type": "text/event-stream" } }) as any;
        return new Response(JSON.stringify(r ?? {}), { status: 200 }) as any;
    };
    return { fetchImpl, calls };
}

/** Split the payload into awkward 7-byte chunks to exercise buffering across reads. */
function chunked(text: string): ReadableStream<Uint8Array> {
    const bytes = new TextEncoder().encode(text);
    let i = 0;
    return new ReadableStream({
        pull(ctrl) {
            if (i >= bytes.length) return ctrl.close();
            ctrl.enqueue(bytes.slice(i, i + 7));
            i += 7;
        },
    });
}

const sse = (events: Array<[string, unknown]>) => events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("");

const TOOLS = [{ type: "function" as const, function: { name: "get_time", description: "Current time", parameters: { type: "object", properties: { tz: { type: "string" } } } } }];

async function collect(gen: AsyncGenerator<any>) {
    const out: any[] = [];
    for await (const c of gen) out.push(c);
    return out;
}

// ---------- Anthropic ----------

test("anthropic: messages mapping (system hoisted, tool_use / tool_result blocks, merging)", () => {
    const { system, messages } = toAnthropicMessages([
        { role: "system", content: "Be brief." },
        { role: "system", content: "Be kind." },
        { role: "user", content: "time in Berlin and Paris?" },
        { role: "assistant", content: "Checking.", tool_calls: [
            { id: "toolu_1", type: "function", function: { name: "get_time", arguments: { tz: "Europe/Berlin" } } },
            { id: "toolu_2", type: "function", function: { name: "get_time", arguments: { tz: "Europe/Paris" } } },
        ] },
        { role: "tool", content: "10:00", tool_call_id: "toolu_1", tool_name: "get_time" },
        { role: "tool", content: "10:00", tool_call_id: "toolu_2", tool_name: "get_time" },
        { role: "user", content: "thanks" },
    ]);
    assert.equal(system, "Be brief.\n\nBe kind.");
    assert.deepEqual(messages.map(m => m.role), ["user", "assistant", "user"]);
    assert.deepEqual(messages[1].content.map(b => b.type), ["text", "tool_use", "tool_use"]);
    assert.deepEqual(messages[1].content[1], { type: "tool_use", id: "toolu_1", name: "get_time", input: { tz: "Europe/Berlin" } });
    // both results in ONE user turn, before any text
    assert.deepEqual(messages[2].content.map(b => b.type), ["tool_result", "tool_result", "text"]);
    assert.deepEqual(messages[2].content[0], { type: "tool_result", tool_use_id: "toolu_1", content: "10:00" });
});

test("anthropic: conversation always starts with a user turn; tools use input_schema; images become blocks", () => {
    const { messages } = toAnthropicMessages([{ role: "assistant", content: "hi" }]);
    assert.equal(messages[0].role, "user");
    assert.deepEqual(toAnthropicTools(TOOLS), [{ name: "get_time", description: "Current time", input_schema: TOOLS[0].function.parameters }]);
    assert.equal(toAnthropicTools([{ type: "function", function: { name: "x", description: "", parameters: {} } }])[0].input_schema.type, "object");
    const img = toAnthropicMessages([{ role: "user", content: "see", images: ["/9j/AAAA"] }]).messages[0].content[0] as any;
    assert.equal(img.source.media_type, "image/jpeg");
});

test("anthropic: request body (max_tokens required, top-level system, stop_sequences) and API-key headers", async () => {
    const { fetchImpl, calls } = stubFetch([{ content: [{ type: "text", text: "Hel" }, { type: "text", text: "lo" }], stop_reason: "end_turn" }]);
    const a = new AnthropicAdapter({ id: "claude" }, { apiKey: "sk-ant-api03-k", fetchImpl });
    const text = await a.chat({ model: "claude-sonnet-5-5", messages: [{ role: "system", content: "S" }, { role: "user", content: "U" }], tools: TOOLS, options: { temperature: 0.2, stop: ["X"] } });
    assert.equal(text, "Hello");
    const c = calls[0];
    assert.equal(c.url, "https://api.anthropic.com/v1/messages");
    assert.equal(c.headers["x-api-key"], "sk-ant-api03-k");
    assert.equal(c.headers["anthropic-version"], "2023-06-01");
    assert.equal(c.headers.Authorization, undefined);
    assert.equal(c.headers["anthropic-beta"], undefined);
    assert.equal(c.headers["User-Agent"], "Jarvis");
    assert.equal(c.body.system, "S");
    assert.equal(c.body.max_tokens, 8192);
    assert.equal(c.body.stream, false);
    assert.equal(c.body.temperature, 0.2);
    assert.deepEqual(c.body.stop_sequences, ["X"]);
    assert.equal(c.body.tools[0].name, "get_time");
    assert.ok(!c.body.messages.some((m: any) => m.role === "system"));
    // explicit num_predict wins
    stubFetch([]);
    const b = a.buildBody({ model: "m", messages: [{ role: "user", content: "x" }], options: { num_predict: 123 } }, true);
    assert.equal(b.max_tokens, 123);
});

test("anthropic: streaming fixture (text, thinking, tool_use partial JSON, usage, stop reason)", async () => {
    const fixture = sse([
        ["message_start", { type: "message_start", message: { id: "msg_1", role: "assistant", usage: { input_tokens: 25, output_tokens: 1 } } }],
        ["ping", { type: "ping" }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Let me " } }],
        ["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "check." } }],
        ["content_block_stop", { type: "content_block_stop", index: 1 }],
        ["content_block_start", { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_9", name: "get_time", input: {} } }],
        ["content_block_delta", { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"tz\": \"Eur" } }],
        ["content_block_delta", { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "ope/Berlin\"}" } }],
        ["content_block_stop", { type: "content_block_stop", index: 2 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 42 } }],
        ["message_stop", { type: "message_stop" }],
    ]);
    const { fetchImpl, calls } = stubFetch([fixture]);
    const a = new AnthropicAdapter({ id: "claude" }, { apiKey: "k", fetchImpl });
    const chunks = await collect(a.chatStream({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "time?" }], tools: TOOLS, stream: true }));
    assert.equal(calls[0].body.stream, true);
    assert.equal(chunks.map(c => c.content).join(""), "Let me check.");
    assert.equal(chunks.map(c => c.thinking).join(""), "hmm");
    const last = chunks[chunks.length - 1];
    assert.equal(last.done, true);
    assert.equal(last.stopReason, "tool_calls");
    assert.deepEqual(last.usage, { promptTokens: 25, completionTokens: 42 });
    assert.equal(last.toolCalls.length, 1);
    assert.equal(last.toolCalls[0].id, "toolu_9");
    assert.deepEqual(last.toolCalls[0].function, { name: "get_time", arguments: { tz: "Europe/Berlin" } });
});

test("anthropic: stream error event and HTTP errors surface; embeddings unsupported", async () => {
    const bad = stubFetch([sse([["error", { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]])]);
    const a = new AnthropicAdapter({ id: "c" }, { apiKey: "k", fetchImpl: bad.fetchImpl });
    await assert.rejects(collect(a.chatStream({ model: "m", messages: [], stream: true })), /overloaded_error/);
    const http = stubFetch([() => new Response(JSON.stringify({ error: { message: "invalid x-api-key" } }), { status: 401 })]);
    const b = new AnthropicAdapter({ id: "c" }, { apiKey: "k", fetchImpl: http.fetchImpl });
    await assert.rejects(b.chat({ model: "m", messages: [] }), /401.*invalid x-api-key/);
    await assert.rejects(b.embed(), UnsupportedOperationError);
    assert.equal(b.supportsEmbeddings, false);
    assert.deepEqual([normalizeStopReason("end_turn"), normalizeStopReason("max_tokens"), normalizeStopReason("tool_use"), normalizeStopReason("refusal")], ["stop", "length", "tool_calls", "other"]);
});

test("anthropic: setup-token mode sends Bearer + oauth beta header, honest identity, no system-prompt spoofing", async () => {
    const { fetchImpl, calls } = stubFetch([{ content: [{ type: "text", text: "ok" }] }]);
    const a = new AnthropicAdapter({ id: "c", authMode: "setup-token" }, { apiKey: "sk-ant-oat01-secrettoken", fetchImpl });
    await a.chat({ model: "m", messages: [{ role: "system", content: "S" }, { role: "user", content: "U" }] });
    const h = calls[0].headers;
    assert.equal(h.Authorization, "Bearer sk-ant-oat01-secrettoken");
    assert.equal(h["anthropic-beta"], "oauth-2025-04-20");
    assert.equal(h["x-api-key"], undefined);
    assert.equal(h["User-Agent"], "Jarvis");
    assert.deepEqual(Object.keys(h).filter(k => /claude|client/i.test(k)), []);
    assert.equal(calls[0].body.system, "S", "system prompt is passed through untouched");
    // api-key mode (default) never sends the beta header
    const k = new AnthropicAdapter({ id: "c", authMode: "api-key" }, { apiKey: "sk-ant-api03-k" });
    assert.deepEqual(Object.keys(k.headers()).sort(), ["User-Agent", "anthropic-version", "x-api-key"]);
});

test("anthropic: rejected setup token gives a clear error; secrets are redacted from errors", async () => {
    const secret = "sk-ant-oat01-supersecretvalue";
    const echo = () => new Response(JSON.stringify({ error: { message: `invalid bearer ${secret}` } }), { status: 401 });
    const a = new AnthropicAdapter({ id: "c", authMode: "setup-token" }, { apiKey: secret, fetchImpl: stubFetch([echo]).fetchImpl });
    await assert.rejects(a.chat({ model: "m", messages: [] }), (e: Error) => {
        assert.match(e.message, /rejected the setup token for third-party use; use an API key/);
        assert.ok(!e.message.includes("supersecretvalue"), e.message);
        return true;
    });
    const k = new AnthropicAdapter({ id: "c", authMode: "api-key" }, { apiKey: "sk-ant-api03-abcdefghij", fetchImpl: stubFetch([() => new Response("bad key sk-ant-api03-abcdefghij", { status: 401 })]).fetchImpl });
    await assert.rejects(k.chat({ model: "m", messages: [] }), (e: Error) => !e.message.includes("abcdefghij") && /401/.test(e.message) && !/setup token/.test(e.message));
    assert.equal(redactSecrets("x sk-ant-oat01-abc_DEF-1 y"), "x sk-ant-*** y");
});

test("anthropic: model discovery paginates via /v1/models and honours custom baseUrl", async () => {
    const { fetchImpl, calls } = stubFetch([
        { data: [{ id: "claude-a", display_name: "A" }], has_more: true, last_id: "claude-a" },
        { data: [{ id: "claude-b" }], has_more: false },
    ]);
    const a = new AnthropicAdapter({ id: "c", baseUrl: "https://proxy.test/v1/" }, { apiKey: "k", fetchImpl });
    const models = await a.listModels();
    assert.deepEqual(models.map(m => m.id), ["claude-a", "claude-b"]);
    assert.equal(models[0].displayName, "A");
    assert.match(calls[0].url, /^https:\/\/proxy\.test\/v1\/models\?limit=100$/);
    assert.match(calls[1].url, /after_id=claude-a/);
});

// ---------- OpenAI ----------

test("openai: discovery keeps chat-capable + embedding models only; key via Bearer; default base URL", async () => {
    const { fetchImpl, calls } = stubFetch([{ data: [
        { id: "gpt-4o" }, { id: "o3-mini" }, { id: "gpt-5" }, { id: "text-embedding-3-small" }, { id: "whisper-1" },
        { id: "dall-e-3" }, { id: "tts-1" }, { id: "omni-moderation-latest" }, { id: "gpt-4o-realtime-preview" }, { id: "babbage-002" }, { id: "gpt-3.5-turbo-instruct" },
    ] }]);
    const a = new OpenAIAdapter({ id: "openai" }, { apiKey: "sk-test", fetchImpl });
    const models = await a.listModels();
    assert.deepEqual(models.map(m => `${m.id}:${m.kind}`), ["gpt-4o:chat", "gpt-5:chat", "o3-mini:chat", "text-embedding-3-small:embedding"]);
    assert.equal(calls[0].url, "https://api.openai.com/v1/models");
    assert.equal(calls[0].headers.Authorization, "Bearer sk-test");
    assert.equal(classifyOpenAIModel("chatgpt-4o-latest"), "chat");
});

test("openai: reasoning models use max_completion_tokens and drop sampling params; stream asks for usage", () => {
    const a = new OpenAIAdapter({ id: "openai" }, { apiKey: "k" });
    const reasoning = a.buildChatBody({ model: "o3-mini", messages: [], options: { num_predict: 50, temperature: 0.1 } } as OllamaChatOptions, true);
    assert.equal(reasoning.max_completion_tokens, 50);
    assert.ok(!("max_tokens" in reasoning) && !("temperature" in reasoning));
    assert.deepEqual(reasoning.stream_options, { include_usage: true });
    const classic = a.buildChatBody({ model: "gpt-4o", messages: [], options: { num_predict: 50, temperature: 0.1 }, keepAlive: -1 } as OllamaChatOptions, false);
    assert.equal(classic.max_tokens, 50);
    assert.equal(classic.temperature, 0.1);
    assert.ok(!("keep_alive" in classic), "never sent to openai");
});

test("openai: streaming chat parses text, tool calls and usage from SSE", async () => {
    const d = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
    const body = d({ choices: [{ delta: { content: "Hi" } }] })
        + d({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "get_time", arguments: "{\"tz\":" } }] } }] })
        + d({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"UTC\"}" } }] }, finish_reason: "tool_calls" }] })
        + d({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 4 } }) + "data: [DONE]\n\n";
    const { fetchImpl } = stubFetch([body]);
    const a = new OpenAIAdapter({ id: "openai" }, { apiKey: "k", fetchImpl });
    const chunks = await collect(a.chatStream({ model: "gpt-4o", messages: [], stream: true }));
    assert.equal(chunks[0].content, "Hi");
    const tc = chunks.find(c => c.toolCalls)!;
    assert.deepEqual(tc.toolCalls[0].function, { name: "get_time", arguments: { tz: "UTC" } });
    assert.equal(tc.toolCalls[0].id, "call_1");
    assert.equal(tc.stopReason, "tool_calls");
    assert.deepEqual(chunks[chunks.length - 1].usage, { promptTokens: 9, completionTokens: 4 });
});

// ---------- OpenAI-compatible / Ollama ----------

test("openai-compatible: discovery parsing tolerates junk, picks up context length", () => {
    assert.deepEqual(parseOpenAIModels({ data: [{ id: "a", context_length: 8192 }, { id: "nomic-embed-text" }, { nope: 1 }, { id: "" }] }), [
        { id: "a", kind: "chat", contextWindow: 8192 }, { id: "nomic-embed-text", kind: "embedding" },
    ]);
    assert.deepEqual(parseOpenAIModels(null), []);
    assert.deepEqual(parseOpenAIModels({ error: "x" }), []);
});

test("openai-compatible: generic flavor never gets keep_alive, /api/* or warm-up; key is optional", async () => {
    const { fetchImpl, calls } = stubFetch([{ data: [{ id: "m1" }] }, { choices: [{ message: { content: "ok" } }] }]);
    const a = new OpenAICompatibleAdapter({ id: "relay", baseUrl: "http://relay.test/v1/", flavor: "generic" }, { fetchImpl });
    assert.equal(await a.warmup("m1"), -1);
    assert.equal(await a.warmupEmbedding("m1"), -1);
    assert.deepEqual(await a.getLoadedModels(), []);
    assert.deepEqual((await a.listModels()).map(m => m.id), ["m1"]);
    assert.equal(await a.chat({ model: "m1", messages: [{ role: "user", content: "hi" }], keepAlive: -1 }), "ok");
    assert.equal(calls.length, 2);
    assert.ok(calls.every(c => !c.url.includes("/api/")));
    assert.equal(calls[0].url, "http://relay.test/v1/models");
    assert.equal(calls[0].headers.Authorization, undefined);
    assert.ok(!("keep_alive" in calls[1].body));
});

test("openai-compatible: auto-detects Ollama via /api/version once; Ollama gets keep_alive, native discovery and embed", async () => {
    const { fetchImpl, calls } = stubFetch([
        { version: "0.5.1" },
        { models: [{ name: "llama3.2:latest" }, { name: "nomic-embed-text:latest" }] },
        { embeddings: [[1, 2]] },
    ]);
    const a = new OpenAICompatibleAdapter({ id: "ollama", baseUrl: "http://127.0.0.1:11434/v1", flavor: "auto" }, { fetchImpl });
    assert.equal(await a.isOllamaNative(), true);
    assert.equal(await a.isOllamaNative(), true);
    assert.equal(calls.filter(c => c.url.endsWith("/api/version")).length, 1, "detection is cached");
    assert.deepEqual((await a.listModels()).map(m => `${m.id}:${m.kind}`), ["llama3.2:latest:chat", "nomic-embed-text:latest:embedding"]);
    assert.deepEqual(await a.embed(["x"], "nomic-embed-text"), [[1, 2]]);
    assert.equal(calls[2].url, "http://127.0.0.1:11434/api/embed");
    assert.equal(a.buildChatBody({ model: "m", messages: [], keepAlive: -1 }, false).keep_alive, -1);
});

test("openai-compatible: detection falls back to generic on 404 and on network errors (not cached)", async () => {
    const a = new OpenAICompatibleAdapter({ id: "r", baseUrl: "http://r.test/v1", flavor: "auto" }, { fetchImpl: stubFetch([() => new Response("{}", { status: 404 })]).fetchImpl });
    assert.equal(await a.isOllamaNative(), false);
    const b = new OpenAICompatibleAdapter({ id: "r", baseUrl: "http://r.test/v1", flavor: "auto" }, { fetchImpl: async () => { throw new Error("ECONNREFUSED"); } });
    assert.equal(await b.isOllamaNative(), false);
    (b as any).fetchImpl = stubFetch([{ version: "1" }]).fetchImpl;
    assert.equal(await b.isOllamaNative(), true, "a transient failure must not be cached");
});

test("openai-compatible: embeddings via /v1/embeddings are sorted by index; test connection reports failures", async () => {
    const { fetchImpl, calls } = stubFetch([{ data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }] }]);
    const a = new OpenAICompatibleAdapter({ id: "r", baseUrl: "http://r.test/v1", flavor: "generic" }, { fetchImpl, apiKey: "k" });
    assert.deepEqual(await a.embed(["a", "b"], "emb"), [[1], [2]]);
    assert.equal(calls[0].url, "http://r.test/v1/embeddings");
    assert.equal(calls[0].headers.Authorization, "Bearer k");
    const down = new OpenAICompatibleAdapter({ id: "r", baseUrl: "http://r.test/v1", flavor: "generic" }, { fetchImpl: async () => { throw new Error("ECONNREFUSED"); } });
    const res = await down.testConnection();
    assert.equal(res.ok, false);
    assert.match(res.error!, /ECONNREFUSED/);
});

// ---------- factory ----------

test("factory: secrets come from env by NAME; blank means unset; adapter type follows config", () => {
    assert.equal(resolveApiKey({ apiKeyEnv: "K" }, { K: "  v " }), "v");
    assert.equal(resolveApiKey({ apiKeyEnv: "K" }, { K: " " }), undefined);
    assert.equal(resolveApiKey({}, { K: "v" }), undefined);
    const mk = (type: any, extra = {}) => createAdapter({ id: "p", type, authMode: "api-key", enabled: true, flavor: "auto", baseUrl: "http://x/v1", ...extra } as any, {});
    assert.equal(mk("anthropic").type, "anthropic");
    assert.equal(mk("openai").type, "openai");
    assert.equal(mk("openai-compatible").type, "openai-compatible");
    assert.equal(mk("anthropic").supportsEmbeddings, false);
});

import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnthropicAdapter, knownContextWindow } from "../ai/providers/anthropic";
import { OpenAIAdapter } from "../ai/providers/openai";
import { OpenAICompatibleAdapter } from "../ai/providers/openaiCompatible";
import type { FetchLike } from "../ai/providers/types";
import promptBuilder, { toolResultFailed } from "../ai/PromptBuilder";
import { loadImageContext } from "../attachments/context";
import { decodeImageRefs, encodeImageRefs } from "../attachments/refs";
import { AttachmentError, prepareAttachments, renderTextAttachments } from "../attachments/prepare";
import { attachmentsDir, getAttachmentMeta, pruneAttachments, saveAttachment } from "../attachments/store";
import { providerImageLimit, wsMaxPayloadBytes } from "../attachments/limits";
import { validateMessage } from "../../shared/protocol";
import type { ConversationMessage, OllamaMessage } from "../types/ai";

process.env.JARVIS_DATA_DIR = mkdtempSync(join(tmpdir(), "jarvis-attach-"));

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("fake-png-body")]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("fake-jpeg-body")]);

interface Call { url: string; body: any }

function stubFetch(replies: unknown[]): { fetchImpl: FetchLike; calls: Call[] } {
    const calls: Call[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
        calls.push({ url, body: init.body ? JSON.parse(init.body) : undefined });
        const r = replies.shift();
        if (typeof r === "string") return new Response(r, { status: 200, headers: { "Content-Type": "text/event-stream" } }) as any;
        return new Response(JSON.stringify(r ?? {}), { status: 200 }) as any;
    };
    return { fetchImpl, calls };
}

const sse = (events: Array<[string, unknown]>) => events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("");

async function collect(gen: AsyncGenerator<any>) {
    const out: any[] = [];
    for await (const c of gen) out.push(c);
    return out;
}

async function withEnv(vars: Record<string, string>, fn: () => Promise<void>): Promise<void> {
    const saved = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
    Object.assign(process.env, vars);
    try { await fn(); } finally {
        for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
}

const userWithImage: OllamaMessage[] = [
    { role: "system", content: "S" },
    { role: "user", content: "what is this?", images: [{ mime: "image/png", data: PNG.toString("base64") }] },
];

test("anthropic: an inline image reaches the request as a base64 image block before the text", async () => {
    const { fetchImpl, calls } = stubFetch([{ content: [{ type: "text", text: "a png" }] }]);
    const a = new AnthropicAdapter({ id: "c" }, { apiKey: "k", fetchImpl });
    assert.equal(await a.chat({ model: "claude-sonnet-5-5", messages: userWithImage }), "a png");
    const content = calls[0].body.messages[0].content;
    assert.equal(content[0].type, "image");
    assert.deepEqual(content[0].source, { type: "base64", media_type: "image/png", data: PNG.toString("base64") });
    assert.equal(content[1].type, "text");
    assert.equal(content[1].text, "what is this?");
});

test("openai: an inline image becomes an image_url data URL part", async () => {
    const { fetchImpl, calls } = stubFetch([{ choices: [{ message: { content: "ok" } }] }]);
    const a = new OpenAIAdapter({ id: "o" }, { apiKey: "k", fetchImpl });
    await a.chat({ model: "gpt-4o", messages: userWithImage });
    const user = calls[0].body.messages.find((m: any) => m.role === "user");
    assert.deepEqual(user.content[0], { type: "text", text: "what is this?" });
    assert.deepEqual(user.content[1], { type: "image_url", image_url: { url: `data:image/png;base64,${PNG.toString("base64")}` } });
    assert.equal(calls[0].body.messages.find((m: any) => m.role === "system").content, "S");
});

test("ollama: the OpenAI-compatible endpoint receives the image as a data URL", async () => {
    const { fetchImpl, calls } = stubFetch([{ choices: [{ message: { content: "ok" } }] }]);
    const a = new OpenAICompatibleAdapter({ id: "ol", baseUrl: "http://127.0.0.1:11434/v1", flavor: "ollama" }, { fetchImpl });
    await a.chat({ model: "llava", messages: [{ role: "user", content: "", images: [{ mime: "image/jpeg", data: JPEG.toString("base64") }] }] });
    assert.ok(calls[0].url.endsWith("/chat/completions"));
    const user = calls[0].body.messages[0];
    assert.deepEqual(user.content, [{ type: "image_url", image_url: { url: `data:image/jpeg;base64,${JPEG.toString("base64")}` } }]);
});

test("prepare: images are sniffed, text files are inlined, and the inline text is fenced as an attachment", async () => {
    const prepared = await prepareAttachments([
        { name: "shot.png", mime: "image/jpeg", data: PNG.toString("base64") },
        { name: "notes.md", mime: "text/markdown", data: Buffer.from("# title\nbody </attachment> end").toString("base64") },
        { name: "main.ts", mime: "application/octet-stream", data: Buffer.from("export const a = 1;").toString("base64") },
    ]);
    assert.equal(prepared.images.length, 1);
    assert.equal(prepared.images[0].mime, "image/png");
    assert.deepEqual(prepared.texts.map(t => t.name), ["notes.md", "main.ts"]);
    const rendered = renderTextAttachments(prepared.texts);
    assert.match(rendered, /<attachment name="notes.md">\n# title\nbody <\\\/attachment> end\n<\/attachment>/);
    assert.match(rendered, /export const a = 1;/);
});

test("prepare: oversize, total, unsupported, binary and invalid inputs are rejected with a code", async () => {
    await withEnv({ JARVIS_ATTACHMENT_MAX_BYTES: "1000", JARVIS_ATTACHMENT_MAX_TOTAL_BYTES: "1500", JARVIS_ATTACHMENT_MAX_TEXT_BYTES: "100" }, async () => {
        const big = Buffer.alloc(1200, 0x61).toString("base64");
        await assert.rejects(prepareAttachments([{ name: "big.txt", mime: "text/plain", data: big }]), (e: unknown) => e instanceof AttachmentError && e.code === "ATTACHMENT_TOO_LARGE" && /POST \/api\/attachments/.test(e.message));
        const mid = Buffer.alloc(900, 0x61).toString("base64");
        await assert.rejects(prepareAttachments([
            { name: "a.txt", mime: "text/plain", data: mid }, { name: "b.txt", mime: "text/plain", data: mid },
        ]), (e: unknown) => e instanceof AttachmentError && e.code === "ATTACHMENT_TOO_LARGE" && /total/.test(e.message));
        await assert.rejects(prepareAttachments([{ name: "long.txt", mime: "text/plain", data: mid }]), (e: unknown) => e instanceof AttachmentError && e.code === "ATTACHMENT_TOO_LARGE" && /text files/.test(e.message));
    });
    const tiny = Buffer.from("x").toString("base64");
    for (const [name, mime] of [["doc.pdf", "application/pdf"], ["pic.svg", "image/svg+xml"], ["clip.mp4", "video/mp4"], ["blob.bin", "application/octet-stream"]]) {
        await assert.rejects(prepareAttachments([{ name, mime, data: tiny }]), (e: unknown) => e instanceof AttachmentError && e.code === "ATTACHMENT_UNSUPPORTED", name);
    }
    await assert.rejects(prepareAttachments([{ name: "fake.png", mime: "image/png", data: tiny }]), (e: unknown) => e instanceof AttachmentError && e.code === "ATTACHMENT_UNSUPPORTED");
    await assert.rejects(prepareAttachments([{ name: "bin.txt", mime: "text/plain", data: Buffer.from([1, 0, 2]).toString("base64") }]), (e: unknown) => e instanceof AttachmentError && e.code === "ATTACHMENT_UNSUPPORTED");
    await assert.rejects(prepareAttachments([{ name: "x.txt", mime: "text/plain", data: "not base64!!" }]), (e: unknown) => e instanceof AttachmentError && e.code === "ATTACHMENT_UNSUPPORTED");
    await assert.rejects(prepareAttachments([{ name: "x.png", mime: "image/png", ref: crypto.randomUUID() }]), (e: unknown) => e instanceof AttachmentError && e.code === "ATTACHMENT_NOT_FOUND");
    await assert.rejects(prepareAttachments([{ name: "x.png", mime: "image/png", ref: "../../etc/passwd" }]), (e: unknown) => e instanceof AttachmentError && e.code === "ATTACHMENT_NOT_FOUND");
});

test("prepare: a stored ref resolves to the stored image without re-sending bytes", async () => {
    const stored = await saveAttachment(PNG, { name: "big.png", mime: "image/png" });
    const prepared = await prepareAttachments([{ name: "ignored.png", mime: "image/png", ref: stored.ref }]);
    assert.deepEqual(prepared.images, [{ name: "big.png", mime: "image/png", ref: stored.ref, size: PNG.length }]);
});

test("the websocket payload limit fits the total inline cap and follows its configuration", async () => {
    assert.ok(wsMaxPayloadBytes() >= Math.ceil(15 * 1024 * 1024 * 4 / 3));
    await withEnv({ JARVIS_ATTACHMENT_MAX_TOTAL_BYTES: "1000" }, async () => assert.equal(wsMaxPayloadBytes(), 4 * 1024 * 1024));
});

test("retention: old unreferenced uploads are pruned, referenced and fresh ones stay", async () => {
    const old = await saveAttachment(PNG, { name: "old.png", mime: "image/png" });
    const kept = await saveAttachment(PNG, { name: "kept.png", mime: "image/png" });
    const fresh = await saveAttachment(PNG, { name: "fresh.png", mime: "image/png" });
    const age = 48 * 3600 * 1000;
    for (const meta of [old, kept]) {
        const past = (Date.now() - age) / 1000;
        utimesSync(join(attachmentsDir(), meta.ref), past, past);
        const current = await getAttachmentMeta(meta.ref);
        writeFileSync(join(attachmentsDir(), `${meta.ref}.json`), JSON.stringify({ ...current, createdAt: Date.now() - age }));
    }
    const removed = await pruneAttachments(ref => ref === kept.ref);
    assert.equal(removed, 1);
    assert.equal(existsSync(join(attachmentsDir(), old.ref)), false);
    assert.equal(existsSync(join(attachmentsDir(), `${old.ref}.json`)), false);
    assert.equal(existsSync(join(attachmentsDir(), kept.ref)), true);
    assert.equal(existsSync(join(attachmentsDir(), fresh.ref)), true);
});

test("image refs round-trip through the stored column and legacy plain refs still decode", () => {
    const ref = crypto.randomUUID();
    const encoded = encodeImageRefs([{ ref, name: "a.png", mime: "image/png" }]);
    assert.deepEqual(decodeImageRefs(encoded), [{ ref, name: "a.png", mime: "image/png" }]);
    assert.deepEqual(decodeImageRefs(ref), [{ ref, name: "image", mime: "image/png" }]);
    assert.deepEqual(decodeImageRefs("not json"), []);
    assert.equal(encodeImageRefs([]), null);
});

test("prompt: only the latest image turns are rebuilt as images, older ones become placeholders", async () => {
    const refs = await Promise.all([1, 2, 3].map(i => saveAttachment(PNG, { name: `p${i}.png`, mime: "image/png" })));
    const history: ConversationMessage[] = refs.map((r, i) => ({
        role: "user" as const, content: `turn ${i}`, timestamp: i, images: [{ ref: r.ref, name: r.name, mime: r.mime }],
    }));
    const ctx = await loadImageContext(history, true);
    const built = promptBuilder.buildChatMessages(history, "S", ctx);
    const users = built.filter(m => m.role === "user");
    assert.equal(users[0].images, undefined);
    assert.match(users[0].content, /\[image: p1\.png\]/);
    assert.equal(users[1].images?.length, 1);
    assert.equal(users[2].images?.length, 1);
    assert.equal(users[2].images![0].data, PNG.toString("base64"));

    const blind = promptBuilder.buildChatMessages(history, "S", await loadImageContext(history, false));
    assert.ok(blind.every(m => m.images === undefined));
    assert.match(blind.filter(m => m.role === "user")[2].content, /\[image: p3\.png\]/);

    const missing = promptBuilder.buildChatMessages([{ role: "user", content: "x", images: [{ ref: crypto.randomUUID(), name: "gone.png", mime: "image/png" }] }], "S", await loadImageContext([{ images: [{ ref: crypto.randomUUID(), name: "gone.png", mime: "image/png" }] }], true));
    assert.match(missing[missing.length - 1].content, /\[image: gone\.png\]/);
});

test("prompt: a tool-result image follows the tool results as a user image message, or a placeholder without vision", async () => {
    const shot = await saveAttachment(PNG, { name: "shot.png", mime: "image/png" });
    const history: ConversationMessage[] = [
        { role: "user", content: "look", timestamp: 1 },
        { role: "assistant", content: "", timestamp: 2, toolCalls: [{ id: "c1", type: "function", function: { name: "browser_screenshot", arguments: {} } }] },
        { role: "tool", content: JSON.stringify({ tool: "browser_screenshot", success: true, data: { ref: shot.ref } }), timestamp: 3, tool_call_id: "c1", tool_name: "browser_screenshot", images: [{ ref: shot.ref, name: shot.name, mime: shot.mime }] },
    ];
    const withVision = promptBuilder.buildChatMessages(history, "S", await loadImageContext(history, true));
    assert.deepEqual(withVision.map(m => m.role), ["system", "user", "assistant", "tool", "user"]);
    assert.equal(withVision[4].images?.[0].mime, "image/png");
    const without = promptBuilder.buildChatMessages(history, "S", await loadImageContext(history, false));
    assert.deepEqual(without.map(m => m.role), ["system", "user", "assistant", "tool"]);
    assert.match(without[3].content, /\[image: shot\.png\]/);
});

test("prompt: failed tool results are flagged, successful and truncated ones are judged from the prefix", () => {
    assert.equal(toolResultFailed('{"tool":"x","success":false,"error":"boom"}'), true);
    assert.equal(toolResultFailed('{"tool":"x","success":true,"data":{"success":false}}'), false);
    assert.equal(toolResultFailed("plain text"), false);
});

const TOOLS = [
    { type: "function" as const, function: { name: "get_time", description: "Time", parameters: { type: "object", properties: {} } } },
    { type: "function" as const, function: { name: "get_date", description: "Date", parameters: { type: "object", properties: {} } } },
];

test("anthropic: deep turns enable extended thinking without temperature and keep max_tokens above the budget", async () => {
    const { fetchImpl, calls } = stubFetch([{ content: [] }, { content: [] }, { content: [] }]);
    const a = new AnthropicAdapter({ id: "c" }, { apiKey: "k", fetchImpl });
    const messages: OllamaMessage[] = [{ role: "system", content: "S" }, { role: "user", content: "hard problem" }];
    await a.chat({ model: "claude-sonnet-5-5", messages, options: { temperature: 0.3, top_k: 5, num_predict: 2000 }, thinking: { budgetTokens: 4000 } });
    const body = calls[0].body;
    assert.deepEqual(body.thinking, { type: "enabled", budget_tokens: 4000 });
    assert.equal(body.temperature, undefined);
    assert.equal(body.top_k, undefined);
    assert.ok(body.max_tokens > 4000);

    await a.chat({ model: "claude-sonnet-5-5", messages, options: { temperature: 0.3 } });
    assert.equal(calls[1].body.thinking, undefined);
    assert.equal(calls[1].body.temperature, 0.3);

    await a.chat({ model: "claude-2.1", messages, thinking: { budgetTokens: 4000 } });
    assert.equal(calls[2].body.thinking, undefined, "models without extended thinking never get the parameter");
    const forced = a.buildBody({ model: "custom-claude", messages, thinking: { budgetTokens: 10, force: true } }, false);
    assert.deepEqual(forced.thinking, { type: "enabled", budget_tokens: 1024 });
});

test("anthropic: cache_control marks the system prompt, the last tool and the last message block", () => {
    const a = new AnthropicAdapter({ id: "c" }, { apiKey: "k" });
    const body = a.buildBody({
        model: "claude-sonnet-5-5",
        tools: TOOLS,
        messages: [
            { role: "system", content: "S" },
            { role: "user", content: "first" },
            { role: "assistant", content: "", tool_calls: [{ id: "t1", type: "function", function: { name: "get_time", arguments: {} } }] },
            { role: "tool", content: "10:00", tool_call_id: "t1", tool_name: "get_time" },
        ],
    }, true) as any;
    const eph = { type: "ephemeral" };
    assert.deepEqual(body.system[0].cache_control, eph);
    assert.equal(body.tools[0].cache_control, undefined);
    assert.deepEqual(body.tools[1].cache_control, eph);
    const last = body.messages[body.messages.length - 1];
    assert.deepEqual(last.content[last.content.length - 1].cache_control, eph);
    assert.equal(body.messages[0].content[0].cache_control, undefined);
    const marked = JSON.stringify(body).split("cache_control").length - 1;
    assert.equal(marked, 3);
});

test("anthropic: a failed tool result carries is_error and a successful one does not", () => {
    const a = new AnthropicAdapter({ id: "c" }, { apiKey: "k" });
    const history: ConversationMessage[] = [
        { role: "user", content: "go", timestamp: 1 },
        { role: "assistant", content: "", timestamp: 2, toolCalls: [
            { id: "t1", type: "function", function: { name: "a", arguments: {} } },
            { id: "t2", type: "function", function: { name: "b", arguments: {} } },
        ] },
        { role: "tool", content: '{"tool":"a","success":false,"error":"denied"}', timestamp: 3, tool_call_id: "t1", tool_name: "a" },
        { role: "tool", content: '{"tool":"b","success":true,"data":1}', timestamp: 4, tool_call_id: "t2", tool_name: "b" },
    ];
    const body = a.buildBody({ model: "claude-sonnet-5-5", messages: promptBuilder.buildChatMessages(history, "S") }, false) as any;
    const results = body.messages[2].content.filter((b: any) => b.type === "tool_result");
    assert.equal(results[0].is_error, true);
    assert.equal(results[1].is_error, undefined);
});

test("anthropic: thinking blocks and signatures are streamed, then passed back unchanged on the tool turn", async () => {
    const stream = sse([
        ["message_start", { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "let me " } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "think" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-abc" } }],
        ["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "opaque" } }],
        ["content_block_start", { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tu1", name: "get_time" } }],
        ["content_block_delta", { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{}" } }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } }],
        ["message_stop", { type: "message_stop" }],
    ]);
    const { fetchImpl, calls } = stubFetch([stream, { content: [] }]);
    const a = new AnthropicAdapter({ id: "c" }, { apiKey: "k", fetchImpl });
    const chunks = await collect(a.chatStream({ model: "claude-sonnet-5-5", messages: [{ role: "user", content: "time?" }], tools: TOOLS, thinking: { budgetTokens: 2000 } }));
    assert.equal(chunks.filter(c => c.thinking).map(c => c.thinking).join(""), "let me think");
    const final = chunks[chunks.length - 1];
    assert.deepEqual(final.thinkingBlocks, [
        { type: "thinking", thinking: "let me think", signature: "sig-abc" },
        { type: "redacted_thinking", data: "opaque" },
    ]);
    assert.equal(final.toolCalls.length, 1);

    const history: ConversationMessage[] = [
        { role: "user", content: "time?", timestamp: 1 },
        { role: "assistant", content: "", timestamp: 2, toolCalls: final.toolCalls, thinkingBlocks: final.thinkingBlocks },
        { role: "tool", content: '{"tool":"get_time","success":true}', timestamp: 3, tool_call_id: final.toolCalls[0].id, tool_name: "get_time" },
    ];
    await a.chat({ model: "claude-sonnet-5-5", messages: promptBuilder.buildChatMessages(history, "S"), tools: TOOLS, thinking: { budgetTokens: 2000 } });
    const sent = calls[1].body;
    assert.deepEqual(sent.thinking, { type: "enabled", budget_tokens: 2000 });
    assert.deepEqual(sent.messages[1].content.map((b: any) => b.type), ["thinking", "redacted_thinking", "tool_use"]);
    assert.deepEqual(sent.messages[1].content[0], { type: "thinking", thinking: "let me think", signature: "sig-abc" });
    assert.deepEqual(sent.messages[1].content[1], { type: "redacted_thinking", data: "opaque" });

    const withoutBlocks = a.buildBody({ model: "claude-sonnet-5-5", messages: promptBuilder.buildChatMessages([history[0], { ...history[1], thinkingBlocks: undefined }, history[2]], "S"), thinking: { budgetTokens: 2000 } }, false) as any;
    assert.equal(withoutBlocks.thinking, undefined, "thinking is switched off rather than sending a tool turn without its thinking blocks");
});

test("anthropic: context windows come from max_input_tokens, then a known-models table, then the constant", async () => {
    const { fetchImpl } = stubFetch([{ data: [
        { id: "claude-sonnet-5-5", max_input_tokens: 1000000 },
        { id: "claude-haiku-5" },
        { id: "claude-2.0" },
        { id: "mystery-model" },
    ] }]);
    const a = new AnthropicAdapter({ id: "c" }, { apiKey: "k", fetchImpl });
    const models = await a.listModels();
    assert.deepEqual(models.map(m => m.contextWindow), [1000000, 200000, 100000, undefined]);
    assert.equal(knownContextWindow("gpt-4o"), undefined);
});

test("image-only user turns are valid for anthropic and openai without a text part", async () => {
    const image = [{ role: "user" as const, content: "", images: [{ mime: "image/webp", data: "UklGRg==" }] }];
    const anthropic = new AnthropicAdapter({ id: "c" }, { apiKey: "k" }).buildBody({ model: "claude-sonnet-5-5", messages: image }, false) as any;
    assert.deepEqual(anthropic.messages[0].content.map((b: any) => b.type), ["image"]);
    const { fetchImpl, calls } = stubFetch([{ choices: [{ message: { content: "ok" } }] }]);
    await new OpenAIAdapter({ id: "o" }, { apiKey: "k", fetchImpl }).chat({ model: "gpt-4o", messages: image });
    assert.deepEqual(calls[0].body.messages[0].content, [{ type: "image_url", image_url: { url: "data:image/webp;base64,UklGRg==" } }]);
});

test("chat schema: empty content needs attachments", () => {
    const base = { type: "chat", id: crypto.randomUUID(), timestamp: 1 };
    assert.equal(validateMessage({ ...base, content: "" }).success, false);
    assert.equal(validateMessage(base).success, false);
    assert.equal(validateMessage({ ...base, attachments: [] }).success, false);
    assert.equal(validateMessage({ ...base, content: "hi" }).success, true);
    const withImage = validateMessage({ ...base, attachments: [{ name: "a.png", mime: "image/png", data: "AA==" }] });
    assert.equal(withImage.success, true);
});

test("provider image limits: anthropic 5 MB, openai 20 MB, others follow the upload cap", async () => {
    const MB = 1024 * 1024;
    assert.equal(providerImageLimit("anthropic"), 5 * MB);
    assert.equal(providerImageLimit("openai"), 20 * MB);
    await withEnv({ JARVIS_ATTACHMENT_MAX_UPLOAD_BYTES: String(7 * MB) }, async () => assert.equal(providerImageLimit("openai-compatible"), 7 * MB));
});

test("prompt: a stored image over the provider limit is replaced by a placeholder", async () => {
    const stored = await saveAttachment(Buffer.concat([PNG, Buffer.alloc(2000)]), { name: "heavy.png", mime: "image/png" });
    const history: ConversationMessage[] = [{ role: "user", content: "x", timestamp: 1, images: [{ ref: stored.ref, name: stored.name, mime: stored.mime }] }];
    const small = promptBuilder.buildChatMessages(history, "S", await loadImageContext(history, true, 1000));
    assert.equal(small[1].images, undefined);
    assert.match(small[1].content, /\[image: heavy\.png\]/);
    const fine = promptBuilder.buildChatMessages(history, "S", await loadImageContext(history, true, 5000));
    assert.equal(fine[1].images?.length, 1);
});

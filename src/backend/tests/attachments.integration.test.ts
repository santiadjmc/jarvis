import { MASTER_KEY, configFile, dataDir } from "./serverTestEnv";
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import puppeteer from "puppeteer";
import {
    JarvisClient, ServerError, type ConnectedMessage, type ServerMessage, type ServerMessageType,
} from "../../shared/protocol";
import Server from "../server";
import { registerMessageHandlers } from "../server/ws/registerHandlers";
import llmClient from "../ai/LLMClient";
import modelManager from "../ai/ModelManager";
import { ProviderRegistry } from "../ai/providers/registry";
import { loadConfig } from "../config/jarvisConfig";
import conversationManager from "../ai/ConversationManager";
import { closeDb } from "../db/connection";
import { runAttachmentPrune } from "../attachments/retention";
import { attachmentsDir, getAttachmentMeta } from "../attachments/store";
import { closeBrowser } from "../agent/Browser/browserSession";
import { deniedReason } from "../utils/fsguard";
import browserTools from "../tools/implementations/browser";

writeFileSync(configFile, JSON.stringify({
    version: 1,
    providers: [
        { id: "fake", type: "openai-compatible", baseUrl: "http://fake.test/v1", authMode: "none", enabled: true, flavor: "generic" },
        { id: "claude", type: "anthropic", apiKeyEnv: "TEST_CLAUDE_KEY", authMode: "api-key", enabled: true },
    ],
    models: [
        { ref: "fake/fake-fast", capabilities: ["chat", "tools"] },
        { ref: "fake/fake-vision", capabilities: ["chat", "tools", "vision"] },
        { ref: "fake/fake-blind", capabilities: ["chat", "tools"] },
        { ref: "claude/claude-sonnet-5-5", capabilities: ["chat", "tools", "vision"] },
    ],
    roles: { fast: "fake/fake-fast", deep: "claude/claude-sonnet-5-5" },
    defaultProvider: "fake",
}));
process.env.TEST_CLAUDE_KEY = "sk-ant-test-key-0000";
process.env.JARVIS_FETCH_ALLOW_PRIVATE = "1";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("integration-png")]);

interface Harness { url: string; http: string; stop(): Promise<void> }
interface Recorded { url: string; body: any }

let harness: Harness;
let pageId = "";
const requests: Recorded[] = [];

function sse(events: unknown[]): Response {
    const body = events.map(e => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("");
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function anthropicSse(events: Array<[string, unknown]>): Response {
    return new Response(events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(""), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const text = (parts: string[]) => [
    ...parts.map(p => ({ choices: [{ index: 0, delta: { content: p } }] })),
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    "[DONE]",
];

const flat = (content: unknown): string => typeof content === "string" ? content : JSON.stringify(content);

const fakeFetch = async (url: string, init: { method: string; body?: string }): Promise<any> => {
    if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "fake-fast" }, { id: "fake-vision" }, { id: "fake-blind" }] }), { status: 200 });
    const body = init.body ? JSON.parse(init.body) : {};
    if (url.endsWith("/chat/completions")) {
        requests.push({ url, body });
        if (!body.stream) return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
        const lastUser = [...body.messages].reverse().find((m: any) => m.role === "user");
        const userText = flat(lastUser?.content);
        if (userText.includes("snap") && !body.messages.some((m: any) => m.role === "tool")) {
            return sse([
                { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_snap", type: "function", function: { name: "browser_screenshot", arguments: JSON.stringify({ pageId }) } }] } }] },
                { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
                "[DONE]",
            ]);
        }
        return sse(text(["seen"]));
    }
    if (url.endsWith("/v1/messages")) {
        requests.push({ url, body });
        return anthropicSse([
            ["message_start", { type: "message_start", message: { usage: { input_tokens: 3, output_tokens: 1 } } }],
            ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }],
            ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "pondering" } }],
            ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } }],
            ["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }],
            ["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "claude says hi" } }],
            ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }],
            ["message_stop", { type: "message_stop" }],
        ]);
    }
    return new Response(JSON.stringify({}), { status: 404 });
};

async function startServer(): Promise<Harness> {
    registerMessageHandlers();
    const server = new Server(0, "127.0.0.1");
    await server.start();
    const address = server.getHttpServer()!.address();
    assert.ok(address && typeof address === "object");
    return { url: `ws://127.0.0.1:${address.port}/ws`, http: `http://127.0.0.1:${address.port}`, stop: () => server.stop() };
}

async function restartServer(): Promise<void> {
    await harness.stop();
    const manager = conversationManager as any;
    manager.conversations.clear();
    manager.sessionIndex.clear();
    manager.compacting.clear();
    manager.compactedAt.clear();
    closeDb();
    harness = await startServer();
}

before(async () => {
    const rebuild = () => {
        (llmClient as any).registry = new ProviderRegistry(loadConfig().config, process.env, fakeFetch as any);
    };
    rebuild();
    llmClient.reload = () => rebuild();
    modelManager.loadFromConfig();

    const fakePage = {
        setRequestInterception: async () => {},
        on: () => {},
        goto: async () => {},
        title: async () => "Fake page",
        evaluate: async () => "body text",
        screenshot: async () => PNG,
        close: async () => {},
    };
    const fakeBrowser = { newPage: async () => fakePage, on: () => {}, connected: true, close: async () => {} };
    (puppeteer as any).launch = async () => fakeBrowser;

    harness = await startServer();
    const opened = await browserTools.find(t => t.name === "browser_open")!.execute({ url: "http://127.0.0.1/" }, { clientId: "t", requestId: "t" }) as any;
    assert.equal(opened.success, true, opened.error);
    pageId = opened.data.pageId;
});

after(async () => {
    await closeBrowser();
    await harness?.stop();
});

interface Session {
    client: JarvisClient;
    frames: ServerMessage[];
    connected: ConnectedMessage;
    close(): void;
}

async function open(): Promise<Session> {
    const client = new JarvisClient({ url: harness.url, apiKey: MASTER_KEY, reconnect: false, requestTimeoutMs: 15000 });
    const frames: ServerMessage[] = [];
    const invalid: string[] = [];
    client.on("message", m => { frames.push(m); });
    client.on("invalid", i => { invalid.push(`${i.error}: ${i.raw}`); });
    const connected = await client.connect();
    return {
        client, frames, connected,
        close() {
            assert.deepEqual(invalid, [], "every server frame must match the shared schemas");
            client.close();
        },
    };
}

async function upload(body: Buffer | string, headers: Record<string, string>, key: string | null = MASTER_KEY): Promise<Response> {
    return fetch(`${harness.http}/api/attachments`, {
        method: "POST",
        headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...headers },
        body: typeof body === "string" ? body : new Uint8Array(body),
    });
}

function age(ref: string): void {
    const past = (Date.now() - 48 * 3600 * 1000) / 1000;
    utimesSync(join(attachmentsDir(), ref), past, past);
    const metaFile = join(attachmentsDir(), `${ref}.json`);
    const meta = JSON.parse(readFileSync(metaFile, "utf-8"));
    writeFileSync(metaFile, JSON.stringify({ ...meta, createdAt: Date.now() - 48 * 3600 * 1000 }));
}

function lastChat(): Recorded {
    const chats = requests.filter(r => r.url.endsWith("/chat/completions") && r.body.stream);
    return chats[chats.length - 1];
}

function imageParts(body: any): any[] {
    return body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content.filter((p: any) => p.type === "image_url") : []);
}

const dataUrl = `data:image/png;base64,${PNG.toString("base64")}`;

test("chat: an inline image reaches a vision model, is stored, and is returned with the history after a restart", async () => {
    const sessionId = `sess-img-${crypto.randomUUID()}`;
    const s = await open();
    await s.client.request({
        type: "chat", content: "what is in this picture", sessionId, model: "fake/fake-vision",
        attachments: [{ name: "pic.png", mime: "image/png", data: PNG.toString("base64") }],
    });
    const parts = imageParts(lastChat().body);
    assert.equal(parts.length, 1);
    assert.equal(parts[0].image_url.url, dataUrl);

    const history = await s.client.request({ type: "history_get", sessionId });
    const user = history.messages.find(m => m.role === "user")!;
    assert.equal(user.images?.length, 1);
    assert.equal(user.images![0].name, "pic.png");
    assert.equal(user.images![0].mime, "image/png");
    const ref = user.images![0].ref;
    assert.equal(user.imageRef, ref);
    s.close();

    await restartServer();
    const again = await open();
    const afterRestart = await again.client.request({ type: "history_get", sessionId });
    assert.deepEqual(afterRestart.messages.find(m => m.role === "user")!.images, user.images);

    await again.client.request({ type: "chat", content: "and the colour?", sessionId, model: "fake/fake-vision" });
    assert.equal(imageParts(lastChat().body).length, 1, "the restored conversation rebuilds the image for the model");

    const fetched = await fetch(`${harness.http}/api/attachments/${ref}`, { headers: { Authorization: `Bearer ${MASTER_KEY}` } });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers.get("content-type"), "image/png");
    assert.equal(fetched.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), PNG);
    assert.equal((await fetch(`${harness.http}/api/attachments/${ref}`)).status, 401);
    assert.equal((await fetch(`${harness.http}/api/attachments/not-a-ref`, { headers: { Authorization: `Bearer ${MASTER_KEY}` } })).status, 404);
    again.close();
});

test("chat: images older than the context window become placeholders for the model", async () => {
    const sessionId = `sess-old-${crypto.randomUUID()}`;
    const s = await open();
    for (const name of ["one.png", "two.png", "three.png"]) {
        await s.client.request({ type: "chat", content: `look at ${name}`, sessionId, model: "fake/fake-vision", attachments: [{ name, mime: "image/png", data: PNG.toString("base64") }] });
    }
    const body = lastChat().body;
    assert.equal(imageParts(body).length, 2);
    assert.match(flat(body.messages.find((m: any) => m.role === "user").content), /\[image: one\.png\]/);
    s.close();
});

test("chat: a model without vision gets MODEL_NO_VISION with the request id and no provider call", async () => {
    const s = await open();
    const before = requests.length;
    const id = crypto.randomUUID();
    await assert.rejects(
        s.client.request({ type: "chat", id, content: "describe this", model: "fake/fake-blind", attachments: [{ name: "pic.png", mime: "image/png", data: PNG.toString("base64") }] } as any),
        (e: unknown) => e instanceof ServerError && e.code === "MODEL_NO_VISION" && e.requestId === id,
    );
    assert.equal(requests.length, before);
    await s.client.request({ type: "chat", content: "text only is fine", model: "fake/fake-blind" });
    assert.equal(requests.length, before + 1);
    s.close();
});

test("chat: oversize, total, unsupported and malformed attachments are rejected with the request id", async () => {
    const s = await open();
    const before = requests.length;
    const saved = { a: process.env.JARVIS_ATTACHMENT_MAX_BYTES, b: process.env.JARVIS_ATTACHMENT_MAX_TOTAL_BYTES };
    process.env.JARVIS_ATTACHMENT_MAX_BYTES = "2000";
    process.env.JARVIS_ATTACHMENT_MAX_TOTAL_BYTES = "3000";
    try {
        const reject = async (attachments: any[], code: string) => {
            const id = crypto.randomUUID();
            await assert.rejects(
                s.client.request({ type: "chat", id, content: "see attached", model: "fake/fake-vision", attachments } as any),
                (e: unknown) => e instanceof ServerError && e.code === code && e.requestId === id,
                code,
            );
        };
        const big = Buffer.concat([PNG, Buffer.alloc(2500)]).toString("base64");
        await reject([{ name: "big.png", mime: "image/png", data: big }], "ATTACHMENT_TOO_LARGE");
        const mid = Buffer.concat([PNG, Buffer.alloc(1500)]).toString("base64");
        await reject([{ name: "a.png", mime: "image/png", data: mid }, { name: "b.png", mime: "image/png", data: mid }], "ATTACHMENT_TOO_LARGE");
        await reject([{ name: "doc.pdf", mime: "application/pdf", data: PNG.toString("base64") }], "ATTACHMENT_UNSUPPORTED");
        await reject([{ name: "drawing.svg", mime: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64") }], "ATTACHMENT_UNSUPPORTED");
        await reject([{ name: "x.png", mime: "image/png", ref: crypto.randomUUID() }], "ATTACHMENT_NOT_FOUND");
    } finally {
        for (const [key, value] of [["JARVIS_ATTACHMENT_MAX_BYTES", saved.a], ["JARVIS_ATTACHMENT_MAX_TOTAL_BYTES", saved.b]] as const) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
    assert.equal(requests.length, before);
    await assert.rejects(
        s.client.request({ type: "chat", content: "x", attachments: [{ name: "n.png", mime: "image/png" }] } as any),
        (e: unknown) => e instanceof ServerError && e.code === "VALIDATION_ERROR" && !!e.requestId,
    );
    s.close();
});

test("chat: a text file is inlined into the user message and needs no vision", async () => {
    const sessionId = `sess-text-${crypto.randomUUID()}`;
    const s = await open();
    await s.client.request({
        type: "chat", content: "summarise the file", sessionId, model: "fake/fake-blind",
        attachments: [{ name: "notes.md", mime: "text/markdown", data: Buffer.from("# Heading\nremember the milk").toString("base64") }],
    });
    const user = lastChat().body.messages.find((m: any) => m.role === "user");
    assert.equal(typeof user.content, "string");
    assert.match(user.content, /summarise the file/);
    assert.match(user.content, /<attachment name="notes.md">\n# Heading\nremember the milk\n<\/attachment>/);
    const history = await s.client.request({ type: "history_get", sessionId });
    assert.equal(history.messages.find(m => m.role === "user")!.images, undefined);
    s.close();
});

test("http upload: authenticated upload returns a ref that chat accepts, large files skip the inline cap", async () => {
    const saved = process.env.JARVIS_ATTACHMENT_MAX_BYTES;
    process.env.JARVIS_ATTACHMENT_MAX_BYTES = "1000";
    try {
        const large = Buffer.concat([PNG, Buffer.alloc(4000)]);
        const res = await upload(large, { "Content-Type": "image/png", "X-File-Name": encodeURIComponent("big picture.png") });
        assert.equal(res.status, 201);
        const meta = await res.json() as { ref: string; name: string; mime: string; size: number };
        assert.match(meta.ref, /^[0-9a-f-]{36}$/);
        assert.deepEqual({ name: meta.name, mime: meta.mime, size: meta.size }, { name: "big picture.png", mime: "image/png", size: large.length });
        assert.equal(existsSync(join(dataDir, "attachments", meta.ref)), true);

        const s = await open();
        await s.client.request({ type: "chat", content: "uploaded picture", model: "fake/fake-vision", attachments: [{ name: "big picture.png", mime: "image/png", ref: meta.ref }] });
        const parts = imageParts(lastChat().body);
        assert.equal(parts.length, 1);
        assert.equal(parts[0].image_url.url, `data:image/png;base64,${large.toString("base64")}`);
        s.close();

        const tooBig = await upload(Buffer.alloc(100), { "Content-Type": "image/png" });
        assert.equal(tooBig.status, 415, "bytes that are not an image are refused whatever the content type says");
    } finally {
        if (saved === undefined) delete process.env.JARVIS_ATTACHMENT_MAX_BYTES; else process.env.JARVIS_ATTACHMENT_MAX_BYTES = saved;
    }
});

test("http upload: text is accepted, unsupported types and oversize bodies are refused, anonymous calls are rejected", async () => {
    const txt = await upload("hello file", { "Content-Type": "text/plain", "X-File-Name": "a.txt" });
    assert.equal(txt.status, 201);
    assert.equal((await txt.json() as any).mime, "text/plain");

    const pdf = await upload(Buffer.from("%PDF-1.4"), { "Content-Type": "application/pdf", "X-File-Name": "a.pdf" });
    assert.equal(pdf.status, 415);
    assert.equal(((await pdf.json()) as any).error.code, "ATTACHMENT_UNSUPPORTED");

    const saved = process.env.JARVIS_ATTACHMENT_MAX_UPLOAD_BYTES;
    process.env.JARVIS_ATTACHMENT_MAX_UPLOAD_BYTES = "500";
    try {
        const big = await upload(Buffer.concat([PNG, Buffer.alloc(2000)]), { "Content-Type": "image/png" });
        assert.equal(big.status, 413);
        assert.equal(((await big.json()) as any).error.code, "ATTACHMENT_TOO_LARGE");
    } finally {
        if (saved === undefined) delete process.env.JARVIS_ATTACHMENT_MAX_UPLOAD_BYTES; else process.env.JARVIS_ATTACHMENT_MAX_UPLOAD_BYTES = saved;
    }

    const anon = await upload(PNG, { "Content-Type": "image/png" }, null);
    assert.equal(anon.status, 401);
    const wrong = await upload(PNG, { "Content-Type": "image/png" }, "jvs_wrong_key");
    assert.equal(wrong.status, 403);
});

test("retention: an unreferenced old upload is pruned while an old image still used by a conversation stays", async () => {
    const orphan = await (await upload(PNG, { "Content-Type": "image/png", "X-File-Name": "orphan.png" })).json() as { ref: string };
    const sessionId = `sess-keep-${crypto.randomUUID()}`;
    const s = await open();
    await s.client.request({ type: "chat", content: "keep this one", sessionId, model: "fake/fake-vision", attachments: [{ name: "keep.png", mime: "image/png", data: PNG.toString("base64") }] });
    const history = await s.client.request({ type: "history_get", sessionId });
    const keptRef = history.messages.find(m => m.role === "user")!.images![0].ref;
    s.close();

    age(orphan.ref);
    age(keptRef);
    const removed = await runAttachmentPrune();
    assert.ok(removed >= 1);
    assert.equal(await getAttachmentMeta(orphan.ref), null);
    assert.notEqual(await getAttachmentMeta(keptRef), null);
});

test("browser_screenshot: the ref reaches the client, the history and, with vision, the model's next step", async () => {
    const sessionId = `sess-shot-${crypto.randomUUID()}`;
    const s = await open();
    await s.client.request({ type: "chat", content: "please snap the page", sessionId, model: "fake/fake-vision" });
    const result = s.frames.find(f => f.type === "tool_result" && f.tool === "browser_screenshot") as Extract<ServerMessage, { type: "tool_result" }>;
    assert.ok(result, "a tool_result frame was sent");
    const data = result.data as { ref: string; mime: string; name: string; path?: string };
    assert.equal(result.success, true);
    assert.match(data.ref, /^[0-9a-f-]{36}$/);
    assert.equal(data.mime, "image/png");
    assert.equal(data.path, undefined, "the server path is not exposed");

    const afterTool = lastChat().body;
    assert.equal(afterTool.messages[afterTool.messages.length - 1].role, "user");
    assert.equal(imageParts(afterTool).length, 1);
    assert.equal(imageParts(afterTool)[0].image_url.url, dataUrl);

    const shown = await fetch(`${harness.http}/api/attachments/${data.ref}`, { headers: { Authorization: `Bearer ${MASTER_KEY}` } });
    assert.deepEqual(Buffer.from(await shown.arrayBuffer()), PNG);

    const history = await s.client.request({ type: "history_get", sessionId });
    const toolMessage = history.messages.find(m => m.role === "tool")!;
    assert.equal(toolMessage.images?.[0].ref, data.ref);

    const blindSession = `sess-shot-blind-${crypto.randomUUID()}`;
    await s.client.request({ type: "chat", content: "please snap the page", sessionId: blindSession, model: "fake/fake-blind" });
    const blindBody = lastChat().body;
    assert.equal(imageParts(blindBody).length, 0);
    const toolText = blindBody.messages.filter((m: any) => m.role === "tool").map((m: any) => m.content).join("\n");
    assert.match(toolText, /\[image: screenshot-/);
    s.close();
});

test("read_file cannot read stored attachments: the data directory stays denied", async () => {
    const meta = await (await upload(PNG, { "Content-Type": "image/png" })).json() as { ref: string };
    assert.match(deniedReason(join(attachmentsDir(), meta.ref)) ?? "", /not allowed/);
});

test("anthropic: a deep turn over the socket sends extended thinking without temperature and streams thinking tokens", async () => {
    const s = await open();
    const before = requests.length;
    const end = await s.client.request({ type: "chat", content: "ponder this properly", tier: "deep" });
    assert.equal(end.fullResponse, "claude says hi");
    const call = requests.slice(before).find(r => r.url.endsWith("/v1/messages"))!;
    assert.equal(call.body.thinking.type, "enabled");
    assert.ok(call.body.max_tokens > call.body.thinking.budget_tokens);
    assert.equal(call.body.temperature, undefined);
    assert.deepEqual(call.body.system[0].cache_control, { type: "ephemeral" });
    assert.ok(s.frames.some(f => f.type === "token" && f.kind === "thinking" && f.content === "pondering"));

    const flagged = requests.length;
    await s.client.request({ type: "chat", content: "quick one", model: "claude/claude-sonnet-5-5", thinking: false });
    assert.equal(requests.slice(flagged).find(r => r.url.endsWith("/v1/messages"))!.body.thinking?.type, "enabled", "the deep model's turn still thinks");
    const fast = requests.length;
    await s.client.request({ type: "chat", content: "flagged thinking", model: "fake/fake-fast", thinking: true });
    assert.equal(requests.slice(fast).filter(r => r.url.endsWith("/chat/completions")).length, 1);
    s.close();
});

test("models_set_role: the embedding role is rejected for an Anthropic model", async () => {
    const s = await open();
    const reply = await s.client.request({ type: "models_set_role", role: "embedding", model: "claude/claude-sonnet-5-5" });
    assert.equal(reply.ok, false);
    assert.equal(reply.code, "INVALID");
    assert.match(reply.error ?? "", /embeddings/);
    const roles = await s.client.request({ type: "models_roles" });
    assert.equal(roles.roles.embedding, undefined);
    s.close();
});

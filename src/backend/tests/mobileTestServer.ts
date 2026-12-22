import { MASTER_KEY, configFile, dataDir } from "./serverTestEnv";
import { rmSync, writeFileSync } from "node:fs";
import Server from "../server";
import { registerMessageHandlers } from "../server/ws/registerHandlers";
import llmClient from "../ai/LLMClient";
import modelManager from "../ai/ModelManager";
import { ProviderRegistry } from "../ai/providers/registry";
import { loadConfig } from "../config/jarvisConfig";
import { closeDb } from "../db/connection";
import { testKey } from "./authHelpers";

writeFileSync(configFile, JSON.stringify({
    version: 1,
    providers: [{ id: "fake", type: "openai-compatible", baseUrl: "http://fake.test/v1", authMode: "none", enabled: true, flavor: "generic" }],
    models: [
        { ref: "fake/fake-fast", capabilities: ["chat", "tools"] },
        { ref: "fake/fake-vision", capabilities: ["chat", "tools", "vision"] },
    ],
    roles: { fast: "fake/fake-fast", deep: "fake/fake-vision" },
    defaultProvider: "fake",
}));

function sse(events: unknown[]): Response {
    const body = events.map(e => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("");
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function reply(parts: string[]): unknown[] {
    return [
        ...parts.map(p => ({ choices: [{ index: 0, delta: { content: p } }] })),
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        "[DONE]",
    ];
}

function textOf(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.filter((p: any) => p.type === "text").map((p: any) => p.text).join(" ");
}

const fakeFetch = async (url: string, init: { method: string; body?: string }): Promise<Response> => {
    if (url.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "fake-fast" }, { id: "fake-vision" }] }), { status: 200 });
    }
    if (url.endsWith("/chat/completions")) {
        const body = init.body ? JSON.parse(init.body) : {};
        if (!body.stream) return new Response(JSON.stringify({ choices: [{ message: { content: "Test chat" } }] }), { status: 200 });
        const user = [...body.messages].reverse().find((m: any) => m.role === "user");
        const images = Array.isArray(user?.content) ? user.content.filter((p: any) => p.type === "image_url").length : 0;
        const text = textOf(user?.content);
        const answer = images > 0 ? `I can see ${images} image${images === 1 ? "" : "s"}.` : `echo: ${text}`;
        return sse(reply([answer.slice(0, 6), answer.slice(6)]));
    }
    return new Response(JSON.stringify({}), { status: 404 });
};

async function main(): Promise<void> {
    (llmClient as any).registry = new ProviderRegistry(loadConfig().config, process.env, fakeFetch as any);
    llmClient.reload = () => { (llmClient as any).registry = new ProviderRegistry(loadConfig().config, process.env, fakeFetch as any); };
    modelManager.loadFromConfig();
    registerMessageHandlers();
    const viewer = testKey("viewer", "user", ["chat:send", "chat:history", "config:read"]);
    const server = new Server(0, "127.0.0.1");
    await server.start();
    const address = server.getHttpServer()!.address();
    if (!address || typeof address !== "object") throw new Error("server did not bind");
    const base = `127.0.0.1:${address.port}`;
    let stopping = false;
    const stop = async (): Promise<void> => {
        if (stopping) return;
        stopping = true;
        try { await server.stop(); } catch {}
        try { closeDb(); } catch {}
        rmSync(dataDir, { recursive: true, force: true });
        process.exit(0);
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    process.stdin.on("end", stop);
    process.stdin.resume();
    process.stdout.write(`${JSON.stringify({ host: base, adminKey: MASTER_KEY, viewerKey: viewer.key })}\n`);
}

main().catch(err => {
    process.stderr.write(`${err?.stack || err}\n`);
    rmSync(dataDir, { recursive: true, force: true });
    process.exit(1);
});

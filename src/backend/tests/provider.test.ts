import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import { parseProvider } from "../ai/config";

async function freshClient(provider: string | undefined) {
    if (provider === undefined) delete process.env.AI_PROVIDER; else process.env.AI_PROVIDER = provider;
    process.env.AI_BASE_URL = "http://relay.test/v1";
    process.env.AI_MODEL ||= "test-fast";
    delete process.env.OLLAMA_BASE_URL;
    const mod = await import(`../ai/LLMClient?${Math.random()}`);
    return mod;
}

test("parseProvider", () => {
    assert.equal(parseProvider(undefined), "auto");
    assert.equal(parseProvider("OLLAMA"), "ollama");
    assert.equal(parseProvider("openai"), "openai");
    assert.equal(parseProvider("bogus"), "auto");
});

test("chat body: keep_alive only for ollama", async () => {
    for (const [prov, expect] of [["ollama", true], ["openai", false]] as const) {
        const { default: client } = await freshClient(prov);
        const body = (client.getAdapter() as any).buildChatBody({ model: "m", messages: [{ role: "user", content: "hi" }], keepAlive: -1 }, false);
        assert.equal("keep_alive" in body, expect, prov);
    }
});

test("openai provider: no warm-up, no /api calls, empty loaded list", async () => {
    const { default: client } = await freshClient("openai");
    assert.equal(await client.warmup("m"), -1);
    assert.equal(await client.warmupEmbedding(), -1);
    assert.deepEqual(await client.getLoadedModels(), []);
    assert.equal(await client.isModelLoaded("m"), false);
});

test("auto-detect: ollama on /api/version 200, openai on 404 / error (no real network)", async () => {
    // LLMClient uses undici fetch; stub with a loopback HTTP server (no external network).
    const http = await import("node:http");
    for (const [status, payload, expected] of [[200, '{"version":"0.5.1"}', true], [404, '{"error":"x"}', false]] as const) {
        const srv = http.createServer((req, res) => { res.statusCode = req.url === "/api/version" ? status : 404; res.end(payload); });
        await new Promise<void>(r => srv.listen(0, "127.0.0.1", r));
        const port = (srv.address() as any).port;
        delete process.env.AI_PROVIDER;
        process.env.AI_BASE_URL = `http://127.0.0.1:${port}/v1`;
        const mod = await import(`../ai/LLMClient?${Math.random()}`);
        assert.equal(await mod.default.isOllamaNative(), expected);
        // cached: second call after close still answers
        srv.close();
        assert.equal(await mod.default.isOllamaNative(), expected);
    }
    // network error -> openai (not cached)
    process.env.AI_BASE_URL = "http://127.0.0.1:1/v1";
    const mod = await import(`../ai/LLMClient?${Math.random()}`);
    assert.equal(await mod.default.isOllamaNative(), false);
});

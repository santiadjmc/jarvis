import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import llmClient from "../ai/LLMClient";
import modelManager from "../ai/ModelManager";
import modelRouter from "../ai/ModelRouter";
import { ProviderRegistry } from "../ai/providers/registry";
import { validateConfig } from "../config/schema";
import { parseCli } from "../../cli/args";

function useConfig(models: Array<{ ref: string; capabilities?: string[] }>, roles: Record<string, string>): void {
    const config = validateConfig({
        version: 1,
        providers: [
            { id: "fake", type: "openai-compatible", baseUrl: "http://fake.test/v1", authMode: "none", enabled: true, flavor: "generic" },
            { id: "cloud", type: "anthropic", authMode: "api-key", apiKeyEnv: "JARVIS_TEST_KEY", enabled: true },
        ],
        models,
        roles,
        defaultProvider: "fake",
    }, "test");
    (llmClient as any).registry = new ProviderRegistry(config, process.env, (async () => new Response("{}", { status: 404 })) as any);
    modelManager.loadFromConfig();
}

const FULL = [{ ref: "fake/a", capabilities: ["chat", "tools"] }, { ref: "fake/b", capabilities: ["chat", "tools"] }, { ref: "cloud/haiku", capabilities: ["chat", "tools"] }];

test("a voice turn goes to the voiceFast model while text chats keep the fast model", async () => {
    useConfig(FULL, { fast: "fake/a", deep: "fake/b", voiceFast: "cloud/haiku" });
    assert.equal(modelManager.getVoiceFast(), "cloud/haiku");
    const spoken = await modelRouter.route({ content: "what is the weather like today", voice: true });
    assert.deepEqual(spoken, { model: "cloud/haiku", tier: "fast", source: "voice" });
    const typed = await modelRouter.route({ content: "what is the weather like today" });
    assert.equal(typed.model, "a");
    assert.equal(typed.source, "routing");
});

test("voice turns that need real reasoning still reach the deep model", async () => {
    useConfig(FULL, { fast: "fake/a", deep: "fake/b", voiceFast: "cloud/haiku" });
    const routed = await modelRouter.route({ content: "prove that the square root of two is irrational", voice: true });
    assert.equal(routed.model, "b");
    assert.equal(routed.tier, "deep");
});

test("an explicit model or a session override beats the voice fast path", async () => {
    useConfig(FULL, { fast: "fake/a", deep: "fake/b", voiceFast: "cloud/haiku" });
    const explicit = await modelRouter.route({ content: "what is the weather like today", voice: true, model: "fake/b" });
    assert.equal(explicit.source, "message");
    assert.equal(explicit.model, "b");
    const session = await modelRouter.route({ content: "what is the weather like today", voice: true, sessionOverride: "fake/b" });
    assert.equal(session.source, "session");
});

test("without a voiceFast role, voice turns use the normal fast model", async () => {
    useConfig(FULL, { fast: "fake/a", deep: "fake/b" });
    assert.equal(modelManager.getVoiceFast(), undefined);
    const routed = await modelRouter.route({ content: "what is the weather like today", voice: true });
    assert.equal(routed.model, "a");
    assert.equal(routed.source, "routing");
});

test("a voiceFast model that cannot use tools never replaces a fast model that can", async () => {
    useConfig([{ ref: "fake/a", capabilities: ["chat", "tools"] }, { ref: "fake/b" }, { ref: "cloud/haiku", capabilities: ["chat"] }], { fast: "fake/a", deep: "fake/b", voiceFast: "cloud/haiku" });
    const routed = await modelRouter.route({ content: "what is the weather like today", voice: true });
    assert.equal(routed.model, "a");
});

test("the voiceFast role is validated like the others", () => {
    assert.throws(() => validateConfig({ version: 1, providers: [{ id: "fake", type: "openai-compatible", baseUrl: "http://fake.test/v1", authMode: "none" }], models: [], roles: { fast: "fake/a", deep: "fake/b", voiceFast: "nope/x" } }), /unknown provider "nope"/);
});

test("the CLI accepts --voice-fast next to the other role flags", () => {
    const parsed = parseCli(["models", "roles", "--fast", "claude/sonnet", "--voice-fast", "claude/haiku"]);
    assert.equal(parsed.flags["voice-fast"], "claude/haiku");
    assert.equal(parsed.flags.fast, "claude/sonnet");
});

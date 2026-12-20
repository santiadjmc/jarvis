import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import llmClient from "../ai/LLMClient";
import modelManager from "../ai/ModelManager";
import { ProviderRegistry } from "../ai/providers/registry";
import { heuristicIsDeep, parseRoutingMode } from "../ai/ModelRouter";
import { composeSystemPrompt, personaName, thinkingBridge, userTitle } from "../ai/persona";
import { validateConfig } from "../config/schema";

function useConfig(models: Array<{ ref: string; capabilities?: string[]; alias?: string }>): void {
    const config = validateConfig({
        version: 1,
        providers: [{ id: "fake", type: "openai-compatible", baseUrl: "http://fake.test/v1", authMode: "none", enabled: true, flavor: "generic" }],
        models,
        roles: { fast: "fake/a", deep: "fake/b" },
        defaultProvider: "fake",
    }, "test");
    (llmClient as any).registry = new ProviderRegistry(config, process.env, (async () => new Response("{}", { status: 404 })) as any);
    modelManager.loadFromConfig();
}

test("ModelManager has no built-in models: with none configured the list is empty", () => {
    useConfig([]);
    assert.deepEqual(modelManager.list(), []);
    assert.deepEqual(modelManager.listAll(), []);
    for (const name of ["llama3.2", "llama3.1", "llama3.1:8b", "mistral:latest", "nomic-embed-text"]) {
        assert.ok(modelManager.validate(name).error, name);
    }
    assert.equal((modelManager as any).set, undefined);
});

test("ModelManager.validate accepts configured, aliased and role models only", () => {
    useConfig([{ ref: "fake/a", capabilities: ["chat", "tools"] }, { ref: "fake/c", alias: "cee" }, { ref: "fake/emb", capabilities: ["embedding"] }]);
    assert.equal(modelManager.validate("fake/a").id, "a");
    assert.equal(modelManager.validate("cee").id, "c");
    assert.equal(modelManager.validate("fake/b").id, "b");
    assert.match(modelManager.validate("fake/zzz").error!, /not configured/);
    assert.match(modelManager.validate("other/x").error!, /not configured/);
    assert.match(modelManager.validate("fake/emb").error!, /embedding/);
    assert.match(modelManager.validate("  ").error!, /empty/);
    modelManager.registerDiscovered("fake", [{ id: "found" }]);
    assert.equal(modelManager.validate("fake/found").id, "found");
});

test("capabilities: only an explicit list can mark a model as lacking tools or vision", () => {
    useConfig([
        { ref: "fake/a", capabilities: ["chat"] },
        { ref: "fake/c", capabilities: ["chat", "tools", "vision"] },
        { ref: "fake/d" },
    ]);
    assert.equal(modelManager.supports("fake/a", "tools"), false);
    assert.equal(modelManager.supports("fake/a", "vision"), false);
    assert.equal(modelManager.supports("fake/c", "tools"), true);
    assert.equal(modelManager.supports("fake/c", "vision"), true);
    assert.equal(modelManager.supports("fake/d", "tools"), true);
    assert.equal(modelManager.supports("fake/unlisted", "vision"), true);
    assert.equal(modelManager.supports(undefined, "tools"), false);
});

test("routing mode parsing keeps the legacy values working", () => {
    assert.equal(parseRoutingMode(undefined), "heuristic");
    assert.equal(parseRoutingMode("auto"), "heuristic");
    assert.equal(parseRoutingMode("classifier"), "classifier");
    assert.equal(parseRoutingMode("FAST"), "fast");
    assert.equal(parseRoutingMode("always_fast"), "fast");
    assert.equal(parseRoutingMode("deep"), "deep");
    assert.equal(parseRoutingMode("always_deep"), "deep");
});

test("heuristic routing: common words alone stay fast, real reasoning work goes deep", () => {
    for (const text of ["please plan my weekend", "compare these two phones for me", "evaluate this sentence please", "what is the plan for today", "calculate my tip on forty dollars"]) {
        assert.equal(heuristicIsDeep(text), false, text);
    }
    for (const text of ["prove that the square root of two is irrational", "what is 17 * 23 + 4", "refactor this module for me", "compare these two approaches and analyze the result", "plan a roadmap and compare the trade-offs"]) {
        assert.equal(heuristicIsDeep(text), true, text);
    }
});

test("persona and honorific come from the environment with today's values as defaults", () => {
    assert.equal(personaName({}), "Jarvis");
    assert.equal(userTitle({}), "sir");
    assert.deepEqual(thinkingBridge({}), ["Let me think about it", ", sir."]);
    assert.equal(personaName({ JARVIS_PERSONA_NAME: "Friday" }), "Friday");
    assert.deepEqual(thinkingBridge({ JARVIS_USER_TITLE: "ma'am" }), ["Let me think about it", ", ma'am."]);
    assert.deepEqual(thinkingBridge({ JARVIS_USER_TITLE: "" }), ["Let me think about it", "."]);
});

test("a client system prompt is appended as additional instructions, never a replacement", () => {
    const base = composeSystemPrompt(undefined, {});
    assert.match(base, /^You are Jarvis/);
    const withExtra = composeSystemPrompt("Answer in French.", {});
    assert.ok(withExtra.startsWith(base));
    assert.match(withExtra, /Additional instructions from the client:\nAnswer in French\.$/);
    assert.equal(composeSystemPrompt("   ", {}), base);
});

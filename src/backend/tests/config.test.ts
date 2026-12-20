import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ConfigValidationError, providerKeyEnvName, validateConfig, parseModelRef } from "../config/schema";
import { addProvider, loadConfig, removeProvider, saveConfig, setRole, synthesizeConfigFromEnv } from "../config/jarvisConfig";
import * as admin from "../config/admin";
import { ProviderRegistry } from "../ai/providers/registry";

const base = () => ({
    providers: [
        { id: "local", type: "openai-compatible", baseUrl: "http://127.0.0.1:11434/v1", authMode: "none" },
        { id: "claude", type: "anthropic", authMode: "api-key", apiKeyEnv: "JARVIS_PROVIDER_CLAUDE_API_KEY" },
    ],
    models: [{ ref: "claude/claude-sonnet-5-5", alias: "sonnet", contextWindow: 200000, capabilities: ["chat", "tools"] }],
    roles: { fast: "local/llama3.2", deep: "claude/claude-sonnet-5-5", embedding: "local/nomic-embed-text", subagent: "claude/claude-sonnet-5-5" },
});

function issues(raw: unknown): string {
    try { validateConfig(raw); } catch (e) { assert.ok(e instanceof ConfigValidationError); return e.message; }
    return "";
}

test("valid config parses and applies defaults", () => {
    const c = validateConfig(base());
    assert.equal(c.version, 1);
    assert.equal(c.providers[0].enabled, true);
    assert.equal(c.providers[0].flavor, "auto");
});

test("validation: clear messages for common mistakes", () => {
    const b: any = base();
    assert.match(issues({ ...b, providers: [{ id: "x", type: "openai-compatible" }, ...b.providers.slice(1)], roles: { ...b.roles, fast: "x/m" } }), /providers\.0\.baseUrl: baseUrl is required/);
    assert.match(issues({ ...b, providers: [{ ...b.providers[1], apiKeyEnv: "sk-ant-abc def" }, b.providers[0]] }), /environment variable NAME/);
    assert.match(issues({ ...b, roles: { ...b.roles, fast: "ghost/m" } }), /unknown provider "ghost"/);
    assert.match(issues({ ...b, roles: { ...b.roles, deep: "nomodelslash" } }), /<providerId>\/<modelId>/);
    assert.match(issues({ ...b, providers: [b.providers[0], b.providers[0]] }), /duplicate provider id/);
    assert.match(issues({ ...b, roles: { ...b.roles, embedding: "claude/x" } }), /no embeddings API/);
    assert.match(issues({ ...b, providers: [{ id: "o", type: "openai", authMode: "none" }, b.providers[0]] }), /openai providers require authMode "api-key"/);
    assert.match(issues({ ...b, providers: [b.providers[0], { id: "c", type: "anthropic", authMode: "none" }] }), /anthropic providers require authMode/);
    assert.match(issues({ ...b, providers: [{ ...b.providers[1], authMode: "bogus" }, b.providers[0]] }), /authMode/);
    assert.match(issues({ ...b, providers: [{ ...b.providers[0], id: "Bad/Id" }] }), /provider id must be lowercase/);
});

test("model refs: split at first slash against known providers; bare names stay bare", () => {
    assert.deepEqual(parseModelRef("claude/claude-sonnet-5-5", ["claude", "local"]), { providerId: "claude", model: "claude-sonnet-5-5" });
    assert.deepEqual(parseModelRef("local/nvidia/nemotron", ["claude", "local"]), { providerId: "local", model: "nvidia/nemotron" });
    assert.deepEqual(parseModelRef("nvidia/nemotron", ["claude", "local"]), { model: "nvidia/nemotron" });
    assert.deepEqual(parseModelRef("llama3.2", ["local"]), { model: "llama3.2" });
});

test("registry resolves refs, bare names (default provider) and canonical ids", () => {
    const reg = new ProviderRegistry(validateConfig(base()), {});
    assert.equal(reg.defaultProviderId, "local");
    assert.deepEqual([reg.resolve("claude/claude-opus-5-5").model, reg.resolve("claude/claude-opus-5-5").provider.id], ["claude-opus-5-5", "claude"]);
    const bare = reg.resolve("llama3.2");
    assert.equal(bare.provider.id, "local");
    assert.equal(bare.ref, "local/llama3.2");
    assert.equal(reg.canonicalId("local/llama3.2"), "llama3.2");
    assert.equal(reg.canonicalId("claude/claude-sonnet-5-5"), "claude/claude-sonnet-5-5");
    assert.equal(reg.resolve().ref, "local/llama3.2");
    const disabled = new ProviderRegistry(validateConfig({ ...base(), providers: [base().providers[0], { ...base().providers[1], enabled: false }] }), {});
    assert.throws(() => disabled.resolve("claude/x"), /disabled/);
});

test("back-compat: no config file -> equivalent config synthesized from AI_* env", () => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-cfg-"));
    const env = { AI_BASE_URL: "http://relay.test/v1/", AI_API_KEY: "k", AI_MODEL: "fast-m", AI_DEEP_MODEL: "deep-m", AI_PROVIDER: "openai", OLLAMA_EMBEDDING_MODEL: "emb", AI_TIMEOUT: "5000" };
    const loaded = loadConfig({ path: join(dir, "missing.json"), env });
    assert.equal(loaded.source, "env");
    const c = loaded.config;
    assert.deepEqual(c.providers[0], { id: "default", type: "openai-compatible", baseUrl: "http://relay.test/v1", authMode: "api-key", apiKeyEnv: "AI_API_KEY", enabled: true, flavor: "generic", timeoutMs: 5000 });
    assert.deepEqual(c.roles, { fast: "default/fast-m", deep: "default/deep-m", embedding: "default/emb" });
    assert.equal(new ProviderRegistry(c, env).canonicalId(c.roles.fast), "fast-m");
    assert.ok(!existsSync(join(dir, "missing.json")), "loading must not write");
});

test("back-compat: pure defaults and legacy OLLAMA_* vars", () => {
    const c = synthesizeConfigFromEnv({});
    assert.equal(c.providers[0].baseUrl, "http://127.0.0.1:11434/v1");
    assert.equal(c.providers[0].flavor, "auto");
    assert.equal(c.providers[0].authMode, "none");
    assert.deepEqual(c.roles, {});
    assert.deepEqual(c.models, []);
    const l = synthesizeConfigFromEnv({ OLLAMA_BASE_URL: "http://h:1234", OLLAMA_DEFAULT_MODEL: "a", OLLAMA_DEEP_MODEL: "b" });
    assert.equal(l.providers[0].baseUrl, "http://h:1234/v1");
    assert.equal(l.providers[0].nativeBaseUrl, "http://h:1234");
    assert.deepEqual([l.roles.fast, l.roles.deep], ["default/a", "default/b"]);
});

test("env fallback only uses the model values that are actually set", () => {
    const onlyFast = synthesizeConfigFromEnv({ AI_MODEL: "m1" });
    assert.deepEqual(onlyFast.roles, { fast: "default/m1", deep: "default/m1" });
    assert.deepEqual(onlyFast.models.map(m => m.ref), ["default/m1"]);
    const withEmbedding = synthesizeConfigFromEnv({ AI_MODEL: "m1", AI_DEEP_MODEL: "m2", OLLAMA_EMBEDDING_MODEL: "e1" });
    assert.deepEqual(withEmbedding.roles, { fast: "default/m1", deep: "default/m2", embedding: "default/e1" });
    assert.equal(withEmbedding.models.length, 3);
    const none = synthesizeConfigFromEnv({});
    assert.equal(none.roles.embedding, undefined);
    assert.throws(() => new ProviderRegistry(none, {}).resolve(), /No model is configured/);
});

test("load: invalid JSON and invalid schema give readable errors; save is atomic and validated", () => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-cfg-"));
    const path = join(dir, "jarvis.config.json");
    saveConfig(validateConfig(base()), path);
    assert.deepEqual(readdirSync(dir), ["jarvis.config.json"], "no temp files left behind");
    assert.equal(loadConfig({ path, env: {} }).source, "file");
    assert.throws(() => saveConfig({ ...validateConfig(base()), roles: { fast: "x/y", deep: "x/y" } } as any, path), ConfigValidationError);
    assert.equal(loadConfig({ path, env: {} }).config.roles.fast, "local/llama3.2", "failed save leaves the file intact");
    require("node:fs").writeFileSync(path, "{nope");
    assert.throws(() => loadConfig({ path, env: {} }), /not valid JSON/);
});

test("pure mutations: add / remove / role guards", () => {
    let c = validateConfig(base());
    c = addProvider(c, { id: "openai", type: "openai" });
    assert.equal(c.providers.find(p => p.id === "openai")!.apiKeyEnv, "JARVIS_PROVIDER_OPENAI_API_KEY");
    assert.throws(() => addProvider(c, { id: "openai", type: "openai" }), /already exists/);
    assert.throws(() => removeProvider(c, "claude"), /used by the "deep" role/);
    c = setRole(c, "deep", "openai/gpt-5");
    c = setRole(c, "subagent", "openai/gpt-5");
    c = removeProvider(c, "claude");
    assert.ok(!c.models.some(m => m.ref.startsWith("claude/")), "models of a removed provider are dropped");
    assert.throws(() => setRole(c, "embedding", "ghost/x"), /unknown provider/);
    assert.throws(() => setRole(c, "fast", undefined), /required/);
    assert.equal(setRole(c, "embedding", undefined).roles.embedding, undefined);
    assert.equal(providerKeyEnvName("my-prov.1"), "JARVIS_PROVIDER_MY_PROV_1_API_KEY");
});

test("admin API: add provider + key (env file only), roles, discovery, connection test, remove", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-admin-"));
    const o: admin.AdminOptions = {
        configPath: join(dir, "jarvis.config.json"),
        envPath: join(dir, ".env"),
        env: { AI_BASE_URL: "http://127.0.0.1:11434/v1", AI_PROVIDER: "ollama" },
        fetchImpl: async (url, init) => {
            assert.equal(init.headers["x-api-key"], "sk-ant-api03-secret");
            const body = url.includes("after_id") ? { data: [{ id: "claude-haiku-5" }], has_more: false } : { data: [{ id: "claude-sonnet-5-5", display_name: "Sonnet 5.5" }], has_more: true, last_id: "claude-sonnet-5-5" };
            return new Response(JSON.stringify(body), { status: 200 }) as any;
        },
    };
    // first mutation materializes the env-synthesized config
    admin.addProviderWithKey({ id: "claude", type: "anthropic" }, "sk-ant-api03-secret", o);
    const file = readFileSync(o.configPath!, "utf-8");
    assert.ok(!file.includes("sk-ant"), "secret must never be written to the config file");
    assert.match(file, /JARVIS_PROVIDER_CLAUDE_API_KEY/);
    assert.equal(readFileSync(o.envPath!, "utf-8"), "JARVIS_PROVIDER_CLAUDE_API_KEY=sk-ant-api03-secret\n");
    assert.equal(o.env!.JARVIS_PROVIDER_CLAUDE_API_KEY, "sk-ant-api03-secret");

    const models = await admin.discoverModels("claude", o);
    assert.deepEqual(models.map(m => m.id), ["claude-sonnet-5-5", "claude-haiku-5"], "follows pagination");
    const t = await admin.testProvider("claude", o);
    assert.equal(t.ok, true);

    admin.setRoleAssignment("deep", "claude/claude-sonnet-5-5", o);
    assert.throws(() => admin.setRoleAssignment("embedding", "claude/claude-sonnet-5-5", o), /no embeddings API/);
    assert.throws(() => admin.removeProviderAndKey("claude", o), /used by the "deep" role/);
    admin.setRoleAssignment("deep", "default/llama3.2", o);
    admin.removeProviderAndKey("claude", o);
    assert.equal(readFileSync(o.envPath!, "utf-8"), "");
    assert.equal(o.env!.JARVIS_PROVIDER_CLAUDE_API_KEY, undefined);
    assert.equal(admin.getConfig(o).providers.length, 1);

    const failing = await admin.testProvider({ id: "bad", type: "openai-compatible", baseUrl: "http://x/v1", authMode: "none", enabled: true, flavor: "generic" }, { ...o, fetchImpl: async () => new Response("nope", { status: 401 }) as any });
    assert.equal(failing.ok, false);
    assert.match(failing.error!, /401/);
});

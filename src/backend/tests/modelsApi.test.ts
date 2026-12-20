import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelsApi } from "../server/ws/modelsApi";
import { validateMessage } from "../../shared/protocol";
import { ProviderRegistry } from "../ai/providers/registry";
import { validateConfig } from "../config/schema";
import { loadConfig } from "../config/jarvisConfig";
import authService from "../auth/AuthService";
import { testKey } from "./authHelpers";
import type { FetchLike } from "../ai/providers/types";

const SECRET = "sk-ant-SUPERSECRETKEYVALUE1234567890";
const uuid = () => crypto.randomUUID();

function setup(opts: { perms?: string[]; failFetch?: boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-modelsapi-"));
    const configPath = join(dir, "jarvis.config.json");
    const env: Record<string, string> = { JARVIS_CONFIG_PATH: configPath, JARVIS_DATA_DIR: dir, ANTHROPIC_KEY: SECRET };
    const cfg = {
        version: 1,
        providers: [
            { id: "claude", type: "anthropic", apiKeyEnv: "ANTHROPIC_KEY", authMode: "api-key", enabled: true },
            { id: "local", type: "openai-compatible", baseUrl: "http://user:pw@127.0.0.1:11434/v1/secret-path?token=abc", authMode: "none", enabled: true },
            { id: "off", type: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1", authMode: "none", enabled: false },
        ],
        models: [
            { ref: "claude/claude-sonnet-5-5", alias: "sonnet", contextWindow: 200000, capabilities: ["chat", "tools", "vision"] },
            { ref: "local/nomic-embed-text", capabilities: ["embedding"] },
        ],
        roles: { fast: "claude/claude-sonnet-5-5", deep: "claude/claude-sonnet-5-5", embedding: "local/nomic-embed-text" },
        defaultProvider: "claude",
    };
    writeFileSync(configPath, JSON.stringify(cfg));
    let fetchCalls = 0;
    const fetchImpl: FetchLike = async (url) => {
        fetchCalls++;
        if (opts.failFetch) throw new Error(`boom ${SECRET} at ${url}`);
        const body = url.includes("anthropic") ? { data: [{ id: "claude-opus-5-5", display_name: "Opus" }] } : { data: [{ id: "llama3.2" }], models: [{ name: "llama3.2" }] };
        return new Response(JSON.stringify(body), { status: 200 }) as any;
    };
    let registry = new ProviderRegistry(validateConfig(cfg), env, fetchImpl);
    let reloads = 0;
    const perms = new Set(opts.perms ?? ["chat:send"]);
    const api = new ModelsApi({
        getRegistry: () => registry,
        reload: () => { reloads++; registry = new ProviderRegistry(loadConfig({ path: configPath, env }).config, env, fetchImpl); },
        hasPermission: (_id, p) => perms.has(p as string) || perms.has("admin:*"),
        admin: { configPath, env, envPath: join(dir, ".env") },
        env,
    });
    return { api, configPath, env, get reloads() { return reloads; }, get fetchCalls() { return fetchCalls; } };
}

test("message schemas: valid, optional fields, and rejects bad input", () => {
    assert.ok(validateMessage({ type: "models_providers", id: uuid() }).success);
    assert.ok(validateMessage({ type: "models_list", id: uuid(), provider: "claude", refresh: true }).success);
    assert.ok(validateMessage({ type: "models_roles", id: uuid() }).success);
    assert.ok(validateMessage({ type: "model_select", id: uuid(), sessionId: "s1", model: "claude/x" }).success);
    assert.ok(validateMessage({ type: "model_select", id: uuid() }).success);
    assert.ok(validateMessage({ type: "models_set_role", id: uuid(), role: "subagent", model: null }).success);
    assert.equal(validateMessage({ type: "models_set_role", id: uuid(), role: "admin", model: "a/b" }).success, false);
    assert.equal(validateMessage({ type: "models_set_role", id: uuid(), role: "fast" }).success, false);
    assert.equal(validateMessage({ type: "models_list", id: "not-a-uuid" }).success, false);
});

test("provider and key management are not part of the protocol (no secret-accepting message)", () => {
    for (const type of ["models_add_provider", "models_set_key", "provider_add", "set_api_key"]) {
        assert.equal(validateMessage({ type, id: uuid(), apiKey: "sk-x", providerId: "p" }).success, false);
    }
    const r = validateMessage({ type: "models_set_role", id: uuid(), role: "fast", model: "claude/a", apiKey: "sk-leak" });
    assert.ok(r.success && !("apiKey" in r.data));
});

test("providers: id/type/enabled/health, no secrets, endpoint reduced to origin", async () => {
    const t = setup();
    const res: any = await t.api.providers(uuid(), true);
    assert.deepEqual(res.providers.map((p: any) => [p.id, p.type, p.enabled, p.health.state]), [
        ["claude", "anthropic", true, "ok"], ["local", "openai-compatible", true, "ok"], ["off", "openai-compatible", false, "disabled"],
    ]);
    assert.equal(res.providers[0].keyConfigured, true);
    assert.equal(res.providers[1].endpoint, "http://127.0.0.1:11434");
    const json = JSON.stringify(res);
    for (const bad of [SECRET, "user:pw", "secret-path", "token=abc", "apiKeyEnv", "ANTHROPIC_KEY"]) assert.ok(!json.includes(bad), `leaked ${bad}`);
});

test("providers: health is cached; refresh forces a new probe; failures are redacted", async () => {
    const t = setup();
    await t.api.providers(uuid(), false);
    const n = t.fetchCalls;
    await t.api.providers(uuid(), false);
    assert.equal(t.fetchCalls, n);
    await t.api.providers(uuid(), true);
    assert.ok(t.fetchCalls > n);

    const bad = setup({ failFetch: true });
    const res: any = await bad.api.providers(uuid(), true);
    assert.equal(res.providers[0].health.state, "down");
    assert.ok(!JSON.stringify(res).includes(SECRET));
});

test("models: configured metadata, discovery on refresh, grouped by provider, no leaks", async () => {
    const t = setup();
    const first: any = await t.api.models(uuid(), undefined, false);
    const sonnet = first.models.find((m: any) => m.ref === "claude/claude-sonnet-5-5");
    assert.equal(sonnet.contextWindow, 200000);
    assert.deepEqual(sonnet.capabilities, ["chat", "tools", "vision"]);
    assert.equal(sonnet.alias, "sonnet");
    assert.equal(first.models.find((m: any) => m.ref === "local/nomic-embed-text").kind, "embedding");
    assert.equal(t.fetchCalls, 0);
    const refreshed: any = await t.api.models(uuid(), undefined, true);
    assert.equal(refreshed.refreshed, true);
    assert.ok(refreshed.models.some((m: any) => m.ref === "claude/claude-opus-5-5" && m.source === "discovered"));
    assert.ok(refreshed.models.some((m: any) => m.ref === "local/llama3.2"));
    assert.ok(!refreshed.models.some((m: any) => m.provider === "off"));
    const again: any = await t.api.models(uuid(), "claude", false);
    assert.ok(again.models.every((m: any) => m.provider === "claude"));
    assert.ok(again.models.some((m: any) => m.ref === "claude/claude-opus-5-5"));
    assert.ok(!JSON.stringify(refreshed).includes(SECRET));
});

test("models: discovery failure is reported per provider, redacted", async () => {
    const t = setup({ failFetch: true });
    const res: any = await t.api.models(uuid(), undefined, true);
    assert.ok(res.errors.length >= 1);
    assert.ok(!JSON.stringify(res).includes(SECRET));
    assert.ok(res.models.length >= 2);
    const unknown: any = await t.api.models(uuid(), "nope", false);
    assert.equal(unknown.errors[0].error, "unknown provider");
});

test("select: validates against configured/discovered models; aliases resolve; empty clears", async () => {
    const t = setup();
    assert.deepEqual(pick(t.api.select(uuid(), "s1", "claude/claude-sonnet-5-5")), { ok: true, model: "claude/claude-sonnet-5-5" });
    assert.equal(t.api.select(uuid(), "s1", "sonnet").model, "claude/claude-sonnet-5-5");
    const bad = t.api.select(uuid(), "s1", "claude/does-not-exist");
    assert.equal(bad.ok, false);
    assert.match(bad.error!, /not configured/);
    assert.equal(t.api.select(uuid(), undefined, "ghost/model").ok, false);
    assert.equal(t.api.select(uuid(), undefined, "off/x").ok, false);
    assert.deepEqual(pick(t.api.select(uuid(), "s1", "")), { ok: true, model: undefined });
    await t.api.models(uuid(), undefined, true);
    assert.equal(t.api.select(uuid(), "s1", "local/llama3.2").ok, true);
});
test("set role: the embedding role is refused for a provider that cannot embed, and the file stays untouched", () => {
    const t = setup({ perms: ["chat:send", "config:write", "models:switch"] });
    const before = readFileSync(t.configPath, "utf-8");
    const r = t.api.setRole(uuid(), "k", "embedding", "claude/claude-sonnet-5-5");
    assert.equal(r.ok, false);
    assert.equal(r.code, "INVALID");
    assert.match(r.error!, /embeddings/);
    assert.equal(readFileSync(t.configPath, "utf-8"), before);
    assert.equal(t.reloads, 0);
    assert.equal(t.api.setRole(uuid(), "k", "embedding", "local/nomic-embed-text").ok, true);
});

function pick(r: any) { return { ok: r.ok, model: r.model }; }

test("roles: current assignments + canEdit reflects permissions", async () => {
    const ro = setup();
    const r1: any = ro.api.roles(uuid(), "k");
    assert.equal(r1.canEdit, false);
    assert.equal(r1.roles.fast, "claude/claude-sonnet-5-5");
    const rw = setup({ perms: ["chat:send", "config:write", "models:switch"] });
    assert.equal((rw.api.roles(uuid(), "k") as any).canEdit, true);
    const onlyWrite = setup({ perms: ["chat:send", "config:write"] });
    assert.equal((onlyWrite.api.roles(uuid(), "k") as any).canEdit, false);
});

test("set role: denied without config:write+models:switch, file untouched", () => {
    const t = setup();
    const before = readFileSync(t.configPath, "utf-8");
    const r = t.api.setRole(uuid(), "k", "fast", "local/llama3.2");
    assert.equal(r.ok, false);
    assert.equal(r.code, "PERMISSION_DENIED");
    assert.equal(readFileSync(t.configPath, "utf-8"), before);
    assert.equal(t.reloads, 0);
});

test("set role: permitted change is saved, reloaded in-process (no restart), and visible", () => {
    const t = setup({ perms: ["chat:send", "config:write", "models:switch"] });
    const r = t.api.setRole(uuid(), "k", "deep", "local/llama3.2");
    assert.equal(r.ok, true);
    assert.equal(r.restartRequired, false);
    assert.equal(r.roles!.deep, "local/llama3.2");
    assert.equal(t.reloads, 1);
    assert.equal(JSON.parse(readFileSync(t.configPath, "utf-8")).roles.deep, "local/llama3.2");
    assert.equal((t.api.roles(uuid(), "k") as any).roles.deep, "local/llama3.2");
    assert.equal(t.api.setRole(uuid(), "k", "fast", "sonnet").roles!.fast, "claude/claude-sonnet-5-5");
    assert.equal(t.api.setRole(uuid(), "k", "subagent", "claude/claude-sonnet-5-5").ok, true);
    const cleared = t.api.setRole(uuid(), "k", "subagent", null);
    assert.equal(cleared.ok, true);
    assert.equal(cleared.roles!.subagent, undefined);
});

test("set role: rejects invalid input without writing", () => {
    const t = setup({ perms: ["config:write", "models:switch"] });
    const before = readFileSync(t.configPath, "utf-8");
    for (const [role, model] of [["fast", null], ["fast", "off/x"], ["embedding", "claude/claude-sonnet-5-5"]] as const) {
        const r = t.api.setRole(uuid(), "k", role, model);
        assert.equal(r.ok, false, `${role}=${model}`);
        assert.equal(r.code, "INVALID");
    }
    assert.equal(readFileSync(t.configPath, "utf-8"), before);
    assert.equal(t.reloads, 0);
});

test("handle(): permission denial for non-chat keys, null for foreign types, real AuthService key roles", async () => {
    const t = setup({ perms: [] });
    const denied: any = await t.api.handle({ type: "models_roles", id: uuid() }, "k");
    assert.equal(denied.type, "error");
    assert.equal(denied.code, "PERMISSION_DENIED");
    assert.equal(await t.api.handle({ type: "ping", id: uuid(), timestamp: 1 }, "k"), null);

    const user = testKey("u", "user");
    const admin = testKey("a", "admin");
    assert.ok(authService.hasPermission(user.id, "chat:send"));
    assert.ok(!authService.hasPermission(user.id, "config:write"));
    assert.ok(authService.hasPermission(admin.id, "models:switch") && authService.hasPermission(admin.id, "config:write"));
});

test("redact removes key values, bearer tokens and URL credentials", () => {
    const t = setup();
    const out = t.api.redact(`bad ${SECRET} Bearer abcdef123456 http://a:b@host/x?api_key=zzz999 sk-abcdefghijkl`);
    for (const bad of [SECRET, "abcdef123456", "a:b@", "zzz999", "sk-abcdefghijkl"]) assert.ok(!out.includes(bad), bad);
});

import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { main } from "../../cli/index";
import { parseCli, UsageError } from "../../cli/args";
import { ENV_SPECS, specFor, validateEnvValue, maskSecret } from "../../cli/envCatalog";
import { createScriptedPrompter } from "../../cli/ui";
import { parseEnvText } from "../config/envFile";
import { closeDb } from "../db/connection";
import { repos } from "../db/repositories";
import type { FetchLike } from "../ai/providers/types";

const KEYS = ["JARVIS_DATA_DIR", "JARVIS_ENV_PATH", "JARVIS_CONFIG_PATH", "JARVIS_DB_PATH", "JARVIS_MASTER_KEY", "AI_API_KEY", "AI_BASE_URL", "AI_MODEL", "AI_DEEP_MODEL", "PORT", "HOST"];

interface Sandbox { dir: string; env: string; config: string; backups: string; run(args: string[], extra?: Parameters<typeof main>[1]): Promise<{ code: number; out: string; err: string }> }

async function sandbox(fn: (s: Sandbox) => Promise<void>, envText = "# Server\nPORT=3000\n\n# Auth\nJARVIS_MASTER_KEY=jvs_change_me_this_is_the_admin_key\n"): Promise<void> {
    const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
    const dir = mkdtempSync(join(tmpdir(), "jarvis-cli-"));
    for (const k of KEYS) delete process.env[k];
    process.env.JARVIS_DATA_DIR = join(dir, "data");
    process.env.JARVIS_ENV_PATH = join(dir, ".env");
    writeFileSync(join(dir, ".env"), envText);
    closeDb();
    const s: Sandbox = {
        dir, env: join(dir, ".env"), config: join(dir, "data", "jarvis.config.json"), backups: join(dir, "data", "backups"),
        async run(args, extra = {}) {
            let out = "", err = "";
            const code = await main(args, { ui: null, stdout: x => { out += x; }, stderr: x => { err += x; }, ...extra });
            return { code, out, err };
        },
    };
    try { await fn(s); } finally {
        closeDb();
        for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
}

const modelsFetch = (ids: string[]): FetchLike => async () => ({
    ok: true, status: 200, statusText: "OK", body: null,
    json: async () => ({ data: ids.map(id => ({ id })) }), text: async () => "",
});
const failingFetch: FetchLike = async () => { throw new Error("connection refused"); };

// ---- parsing ----

test("parseCli handles positionals, flags, short options and rejects unknown flags", () => {
    const a = parseCli(["providers", "add", "--type", "openai", "--id=oa", "-y", "--json"]);
    assert.deepEqual(a.positionals, ["providers", "add"]);
    assert.equal(a.flags.type, "openai");
    assert.equal(a.flags.id, "oa");
    assert.equal(a.flags.yes, true);
    assert.equal(a.flags.json, true);
    assert.throws(() => parseCli(["--bogus"]), UsageError);
});

test("help, unknown command and usage errors return the right exit codes", async () => {
    await sandbox(async s => {
        const h = await s.run(["--help"]);
        assert.equal(h.code, 0);
        assert.match(h.out, /jarvis setup|setup /);
        assert.equal((await s.run([])).code, 0);
        const u = await s.run(["nope"]);
        assert.equal(u.code, 2);
        assert.match(u.err, /unknown command/);
        const j = await s.run(["nope", "--json"]);
        assert.ok(JSON.parse(j.out).error);
        assert.equal((await s.run(["subagents"])).code, 0);
        assert.match((await s.run(["--help"])).out, /agents /);
    });
});

// ---- catalog ----

test("the settings catalog covers every key in .env.example", () => {
    const example = parseEnvText(readFileSync(join(__dirname, "..", "..", "..", ".env.example"), "utf-8"));
    const missing = Object.keys(example).filter(k => !specFor(k));
    assert.deepEqual(missing, [], `add these to src/cli/envCatalog.ts: ${missing.join(", ")}`);
    // And every default in the catalog that .env.example also sets must validate.
    for (const spec of ENV_SPECS) {
        if (spec.key === "JARVIS_MASTER_KEY") continue;
        const v = example[spec.key] ?? spec.default;
        if (v !== undefined) assert.equal(validateEnvValue(spec, v), undefined, `${spec.key}=${v}`);
    }
});

test("validateEnvValue enforces types, ranges, enums and the master key rules", () => {
    const v = (k: string, val: string) => validateEnvValue(specFor(k)!, val);
    assert.match(v("PORT", "abc")!, /whole number/);
    assert.match(v("PORT", "70000")!, /≤/);
    assert.equal(v("PORT", "8080"), undefined);
    assert.match(v("JARVIS_ROUTING", "sometimes")!, /one of/);
    assert.match(v("TRUST_PROXY", "yes")!, /0, 1/);
    assert.match(v("JARVIS_SEARXNG_URL", "nope")!, /URL/);
    assert.match(v("CORS_ORIGINS", "http://ok.com, ftp://x")!, /http/);
    assert.match(v("JARVIS_MASTER_KEY", "jvs_change_me_this_is_the_admin_key")!, /placeholder/);
    assert.match(v("JARVIS_MASTER_KEY", "short")!, /32/);
    assert.equal(v("SMTP_HOST", ""), undefined);
    assert.ok(maskSecret("sk-ant-1234567890abcdef").includes("••••"));
    assert.ok(!maskSecret("sk-ant-1234567890abcdef").includes("1234567890"));
});

// ---- config ----

test("config set/get/unset: validated, comment-preserving, backed up, secrets masked", async () => {
    await sandbox(async s => {
        const set = await s.run(["config", "set", "PORT", "4000", "--json"]);
        assert.equal(set.code, 0);
        const j = JSON.parse(set.out);
        assert.equal(j.restartNeeded, true);
        assert.equal(j.backups.length, 1);
        const text = readFileSync(s.env, "utf-8");
        assert.ok(text.startsWith("# Server\nPORT=4000\n"), text);
        assert.ok(text.includes("# Auth\n"));
        assert.equal(readdirSync(s.backups).filter(f => f.startsWith(".env.")).length, 1);
        assert.match(readFileSync(join(s.backups, readdirSync(s.backups)[0]), "utf-8"), /PORT=3000/);

        const bad = await s.run(["config", "set", "PORT", "nope"]);
        assert.equal(bad.code, 2);
        assert.equal(parseEnvText(readFileSync(s.env, "utf-8")).PORT, "4000");
        assert.equal((await s.run(["config", "set", "NOT_A_KEY", "1"])).code, 2);
        assert.equal((await s.run(["config", "set", "NOT_A_KEY", "1", "--force"])).code, 0);

        const gen = JSON.parse((await s.run(["config", "set", "JARVIS_MASTER_KEY", "--generate", "--json"])).out);
        assert.match(gen.generatedValue, /^jvs_[A-Za-z0-9_-]{40,}$/);
        const masked = JSON.parse((await s.run(["config", "get", "JARVIS_MASTER_KEY", "--json"])).out);
        assert.ok(!masked.value.includes(gen.generatedValue));
        assert.equal(masked.source, ".env");
        const shown = JSON.parse((await s.run(["config", "get", "JARVIS_MASTER_KEY", "--show-secrets", "--json"])).out);
        assert.equal(shown.value, gen.generatedValue);
        const list = await s.run(["config", "list", "--json"]);
        assert.ok(!list.out.includes(gen.generatedValue));
        assert.equal((await s.run(["config", "set", "JARVIS_MASTER_KEY", "tooshort"])).code, 2);

        const un = JSON.parse((await s.run(["config", "unset", "PORT", "--json"])).out);
        assert.equal(un.removed, true);
        const port = JSON.parse((await s.run(["config", "get", "PORT", "--json"])).out);
        assert.equal(port.source, "default");
        assert.equal(port.value, "3000");
    });
});

test("config set --no-backup skips the backup; secrets can come from stdin", async () => {
    await sandbox(async s => {
        await s.run(["config", "set", "HOST", "127.0.0.1", "--no-backup"]);
        assert.equal(existsSync(s.backups), false);
        const r = await s.run(["config", "set", "SMTP_PASS", "--api-key-stdin"], { base: { readStdin: async () => "s3cret-pass\n" } });
        assert.equal(r.code, 0);
        assert.equal(parseEnvText(readFileSync(s.env, "utf-8")).SMTP_PASS, "s3cret-pass");
        assert.ok(!r.out.includes("s3cret-pass"));
    });
});

test("config edit (interactive) writes validated answers via the prompter", async () => {
    await sandbox(async s => {
        const ui = createScriptedPrompter([
            "Server", ["PORT", "TRUST_PROXY"], // group, keys to change
            "4321", true,                      // PORT text, TRUST_PROXY confirm
            "__back",
        ]);
        const r = await s.run(["config", "edit"], { ui });
        assert.equal(r.code, 0);
        const env = parseEnvText(readFileSync(s.env, "utf-8"));
        assert.equal(env.PORT, "4321");
        assert.equal(env.TRUST_PROXY, "1");
        assert.equal(ui.remaining(), 0);
    });
});

// ---- providers & models ----

test("providers add: secrets go to .env only, non-secrets to the config file; remove cleans the key", async () => {
    await sandbox(async s => {
        const add = await s.run(["providers", "add", "--type", "anthropic", "--id", "claude", "--api-key-stdin", "--offline", "--json"], { base: { readStdin: async () => "sk-ant-api03-SECRETVALUE\n" } });
        assert.equal(add.code, 0, add.err + add.out);
        const cfgText = readFileSync(s.config, "utf-8");
        assert.ok(!cfgText.includes("SECRETVALUE"));
        const cfg = JSON.parse(cfgText);
        const p = cfg.providers.find((x: any) => x.id === "claude");
        assert.equal(p.authMode, "api-key");
        assert.equal(p.apiKeyEnv, "JARVIS_PROVIDER_CLAUDE_API_KEY");
        assert.equal(parseEnvText(readFileSync(s.env, "utf-8")).JARVIS_PROVIDER_CLAUDE_API_KEY, "sk-ant-api03-SECRETVALUE");

        const list = await s.run(["providers", "list", "--json"]);
        assert.ok(!list.out.includes("SECRETVALUE"));
        assert.equal(JSON.parse(list.out).providers.find((x: any) => x.id === "claude").keyConfigured, true);

        const dup = await s.run(["providers", "add", "--type", "anthropic", "--id", "claude", "--api-key-stdin", "--offline"], { base: { readStdin: async () => "k" } });
        assert.equal(dup.code, 1);

        // roles still use the synthesized default provider, so removing claude is fine
        const rm = await s.run(["providers", "remove", "claude", "--yes", "--json"]);
        assert.equal(rm.code, 0, rm.err);
        assert.equal(parseEnvText(readFileSync(s.env, "utf-8")).JARVIS_PROVIDER_CLAUDE_API_KEY, undefined);
        assert.equal((await s.run(["providers", "remove", "claude"])).code, 2);
    });
});

test("keyless providers need no key; key providers do", async () => {
    await sandbox(async s => {
        const local = await s.run(["providers", "add", "--type", "openai-compatible", "--id", "lm", "--base-url", "http://127.0.0.1:1234/v1", "--no-key", "--offline"]);
        assert.equal(local.code, 0, local.err);
        const missing = await s.run(["providers", "add", "--type", "openai", "--id", "oa", "--offline"]);
        assert.equal(missing.code, 2);
    });
});

test("providers test runs a live (mocked) connection test and reports failures via exit code", async () => {
    await sandbox(async s => {
        await s.run(["providers", "add", "--type", "openai-compatible", "--id", "lm", "--base-url", "http://127.0.0.1:1234/v1", "--flavor", "generic", "--no-key", "--offline"]);
        const ok = await s.run(["providers", "test", "lm", "--json"], { base: { fetchImpl: modelsFetch(["a", "b"]) } });
        assert.equal(ok.code, 0, ok.out + ok.err);
        assert.equal(JSON.parse(ok.out).results[0].modelCount, 2);
        const bad = await s.run(["providers", "test", "lm", "--json"], { base: { fetchImpl: failingFetch } });
        assert.equal(bad.code, 1);
        assert.equal(JSON.parse(bad.out).results[0].ok, false);
    });
});

test("models discover/add/alias/roles/remove round trip", async () => {
    await sandbox(async s => {
        await s.run(["providers", "add", "--type", "openai-compatible", "--id", "lm", "--base-url", "http://127.0.0.1:1234/v1", "--flavor", "generic", "--no-key", "--offline"]);
        const f = modelsFetch(["chat-a", "chat-b", "text-embedding-x"]);
        const peek = await s.run(["models", "discover", "--provider", "lm", "--json"], { base: { fetchImpl: f } });
        assert.equal(JSON.parse(peek.out).providers.lm.found.length, 3);
        const added = await s.run(["models", "discover", "--provider", "lm", "--yes", "--json"], { base: { fetchImpl: f } });
        assert.equal(added.code, 0, added.err + added.out);
        const refs = JSON.parse((await s.run(["models", "list", "--json"])).out).models.map((m: any) => m.ref);
        assert.ok(refs.includes("lm/chat-a") && refs.includes("lm/text-embedding-x"));

        const roles = await s.run(["models", "roles", "--fast", "lm/chat-a", "--deep", "lm/chat-b", "--embedding", "lm/text-embedding-x", "--json"]);
        assert.equal(roles.code, 0, roles.err);
        assert.deepEqual(JSON.parse(roles.out).roles, { fast: "lm/chat-a", deep: "lm/chat-b", embedding: "lm/text-embedding-x" });
        assert.equal((await s.run(["models", "alias", "lm/chat-a", "quick"])).code, 0);
        assert.equal(JSON.parse(readFileSync(s.config, "utf-8")).models.find((m: any) => m.ref === "lm/chat-a").alias, "quick");
        const inUse = await s.run(["models", "remove", "lm/chat-a"]);
        assert.equal(inUse.code, 1);
        assert.match(inUse.err, /role/);
        assert.equal((await s.run(["models", "roles", "--subagent", "none"])).code, 0);
    });
});

test("models roles refuses the embedding role on an Anthropic provider", async () => {
    await sandbox(async s => {
        await s.run(["providers", "add", "--type", "anthropic", "--id", "claude", "--no-key", "--offline"]);
        const r = await s.run(["models", "roles", "--embedding", "claude/claude-sonnet-5-5"]);
        assert.equal(r.code, 1);
        assert.match(r.err, /embeddings/);
        const roles = JSON.parse((await s.run(["models", "roles", "--json"])).out).roles;
        assert.notEqual(roles.embedding, "claude/claude-sonnet-5-5");
    });
});

// ---- data ----

function seed(): void {
    const r = repos();
    r.memories.insert({ id: "m1", content: "Franco likes espresso" });
    r.memories.insert({ id: "m2", content: "Server runs on port 3000" });
}

test("data: stats, memory pin/search/delete and JSON output", async () => {
    await sandbox(async s => {
        seed();
        const st = JSON.parse((await s.run(["data", "stats", "--json"])).out);
        assert.equal(st.memories.total, 2);
        const found = JSON.parse((await s.run(["data", "memories", "search", "espresso", "--json"])).out);
        assert.equal(found.memories[0].id, "m1");
        assert.equal((await s.run(["data", "memories", "pin", "m1"])).code, 0);
        assert.equal(JSON.parse((await s.run(["data", "memories", "show", "m1", "--json"])).out).pinned, true);
        assert.equal((await s.run(["data", "memories", "delete", "m2"])).code, 2, "needs --yes without a terminal");
        assert.equal((await s.run(["data", "memories", "delete", "m2", "--yes"])).code, 0);
        assert.equal(repos().memories.count(), 1);
    });
});

function embeddingConfig(path: string, withRole: boolean): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({
        version: 1,
        providers: [{ id: "oa", type: "openai-compatible", baseUrl: "http://emb.test/v1", authMode: "none", flavor: "generic" }],
        models: [{ ref: "oa/chat-m", capabilities: ["chat"] }, { ref: "oa/emb-m", capabilities: ["embedding"] }],
        roles: { fast: "oa/chat-m", deep: "oa/chat-m", ...(withRole ? { embedding: "oa/emb-m" } : {}) },
    }));
}

const embedFetch: FetchLike = async (_url, init) => {
    const input = JSON.parse(String((init as any)?.body ?? "{}")).input as string[];
    return { ok: true, status: 200, statusText: "OK", body: null, json: async () => ({ data: input.map((_t, index) => ({ index, embedding: [1, index + 1] })) }), text: async () => "" };
};

test("data reembed: refuses without an embedding role, dry-runs, then re-embeds every memory and resumes cleanly", async () => {
    await sandbox(async s => {
        seed();
        repos().memories.insert({ id: "m3", content: "old vector", embedding: [9, 9], embeddingModel: "stale-model" });
        embeddingConfig(s.config, false);
        const none = await s.run(["data", "reembed", "--json"]);
        assert.equal(none.code, 1);
        assert.match(JSON.parse(none.out).error, /no embedding role/);

        embeddingConfig(s.config, true);
        const dryRun = await s.run(["data", "reembed", "--dry-run", "--json"]);
        const dry = JSON.parse(dryRun.out);
        assert.equal(dry.model, "oa/emb-m", dryRun.out + dryRun.err);
        assert.equal(dry.pending, 3);
        assert.equal(repos().memories.countNeedingEmbedding("oa/emb-m"), 3);

        const run = await s.run(["data", "reembed", "--json", "--batch", "2", "--delay-ms", "0"], { base: { fetchImpl: embedFetch } });
        assert.equal(run.code, 0, run.err);
        const j = JSON.parse(run.out);
        assert.equal(j.embedded, 3);
        assert.equal(j.remaining, 0);
        assert.deepEqual(repos().memories.embeddingModels(), [{ model: "oa/emb-m", count: 3 }]);

        const again = JSON.parse((await s.run(["data", "reembed", "--json"], { base: { fetchImpl: embedFetch } })).out);
        assert.equal(again.total, 0);
        assert.match((await s.run(["--help"])).out, /reembed/);
    });
});

test("data clear refuses without confirmation, then backs up before deleting", async () => {
    await sandbox(async s => {
        seed();
        const no = await s.run(["data", "clear", "memories"]);
        assert.notEqual(no.code, 0);
        assert.equal(repos().memories.count(), 2);
        assert.equal((await s.run(["data", "clear", "bogus", "--yes"])).code, 2);

        const yes = await s.run(["data", "clear", "memories", "--yes", "--json"]);
        assert.equal(yes.code, 0, yes.err);
        const j = JSON.parse(yes.out);
        assert.equal(j.removed.memories, 2);
        assert.equal(repos().memories.count(), 0);
        const backup = JSON.parse(readFileSync(j.backup, "utf-8"));
        assert.equal(backup.memories.length, 2);
        assert.ok(j.backup.startsWith(s.backups));

        // --no-backup is ignored for data clears
        seed();
        const again = JSON.parse((await s.run(["data", "clear", "all", "--yes", "--no-backup", "--json"])).out);
        assert.ok(existsSync(again.backup));
    });
});

test("data clear (interactive) requires typing the scope word", async () => {
    await sandbox(async s => {
        seed();
        const wrong = await s.run(["data", "clear", "memories"], { ui: createScriptedPrompter(["yes"]) });
        assert.equal(wrong.code, 1);
        assert.equal(repos().memories.count(), 2);
        const right = await s.run(["data", "clear", "memories"], { ui: createScriptedPrompter(["memories"]) });
        assert.equal(right.code, 0);
        assert.equal(repos().memories.count(), 0);
    });
});

test("data export writes a private JSON file", async () => {
    await sandbox(async s => {
        seed();
        const out = join(s.dir, "export.json");
        const r = await s.run(["data", "export", "--out", out, "--json"]);
        assert.equal(r.code, 0, r.err);
        assert.equal(JSON.parse(readFileSync(out, "utf-8")).memories.length, 2);
    });
});

// ---- doctor & setup ----

test("doctor flags the placeholder master key, then passes after setup", async () => {
    await sandbox(async s => {
        const bad = JSON.parse((await s.run(["doctor", "--offline", "--json"])).out);
        assert.equal(bad.ok, false);
        assert.equal(bad.checks.find((c: any) => c.id === "master-key").status, "fail");
        assert.ok(bad.checks.find((c: any) => c.id === "master-key").fix);

        const setup = await s.run(["setup", "--yes", "--offline", "--json", "--type", "openai-compatible", "--id", "lm", "--base-url", "http://127.0.0.1:1234/v1", "--no-key", "--no-models", "--port", "4100", "--origins", "https://jarvis.example.com"]);
        assert.equal(setup.code, 0, setup.err + setup.out);
        const sj = JSON.parse(setup.out);
        assert.match(sj.masterKey, /^jvs_/);
        const env = parseEnvText(readFileSync(s.env, "utf-8"));
        assert.equal(env.JARVIS_MASTER_KEY, sj.masterKey);
        assert.equal(env.PORT, "4100");
        assert.equal(env.CORS_ORIGINS, "https://jarvis.example.com");

        const good = JSON.parse((await s.run(["doctor", "--offline", "--json"])).out);
        assert.equal(good.checks.find((c: any) => c.id === "master-key").status, "ok");
        assert.equal(good.checks.find((c: any) => c.id === "database").status, "ok");
    });
});

test("doctor warns when no embedding role is set and flags memories that still need re-embedding", async () => {
    await sandbox(async s => {
        embeddingConfig(s.config, false);
        const warn = JSON.parse((await s.run(["doctor", "--offline", "--json"])).out).checks.find((c: any) => c.id === "embedding");
        assert.equal(warn.status, "warn");
        assert.match(warn.message, /No embedding role/);
        embeddingConfig(s.config, true);
        repos().memories.insert({ id: "old", content: "stale", embedding: [1], embeddingModel: "other" });
        const stale = JSON.parse((await s.run(["doctor", "--offline", "--json"])).out).checks.find((c: any) => c.id === "embedding");
        assert.equal(stale.status, "warn");
        assert.match(stale.message, /1 memories/);
        assert.match(stale.fix, /data reembed/);
        repos().memories.setEmbedding("old", [1], "oa/emb-m");
        const ok = JSON.parse((await s.run(["doctor", "--offline", "--json"])).out).checks.find((c: any) => c.id === "embedding");
        assert.equal(ok.status, "ok");
    });
});

test("doctor reports provider failures with a fix and a non-zero exit", async () => {
    await sandbox(async s => {
        await s.run(["config", "set", "JARVIS_MASTER_KEY", "--generate"]);
        await s.run(["providers", "add", "--type", "openai-compatible", "--id", "lm", "--base-url", "http://127.0.0.1:1234/v1", "--flavor", "generic", "--no-key", "--offline"]);
        const r = await s.run(["doctor", "--json"], { base: { fetchImpl: failingFetch } });
        assert.equal(r.code, 1);
        const lm = JSON.parse(r.out).checks.find((c: any) => c.id === "provider:lm");
        assert.equal(lm.status, "fail");
        assert.ok(lm.fix);
    });
});

test("doctor explains how to add a model when none is configured", async () => {
    await sandbox(async s => {
        await s.run(["config", "set", "JARVIS_MASTER_KEY", "--generate"]);
        mkdirSync(dirname(s.config), { recursive: true });
        writeFileSync(s.config, JSON.stringify({
            version: 1,
            providers: [{ id: "lm", type: "openai-compatible", baseUrl: "http://127.0.0.1:1234/v1", authMode: "none", flavor: "generic" }],
            models: [],
            roles: { fast: "lm/a", deep: "lm/b" },
            defaultProvider: "lm",
        }));
        const checks = JSON.parse((await s.run(["doctor", "--offline", "--json"])).out).checks;
        const models = checks.find((c: any) => c.id === "models");
        assert.equal(models.status, "warn");
        assert.match(models.fix, /jarvis models add/);
        assert.match(models.fix, /jarvis models discover/);
    });
});

test("the env catalog knows the routing modes and the persona keys", () => {
    for (const mode of ["heuristic", "classifier", "fast", "deep"]) assert.equal(validateEnvValue(specFor("JARVIS_ROUTING")!, mode), undefined, mode);
    assert.equal(specFor("JARVIS_ROUTING")!.default, "heuristic");
    assert.equal(specFor("JARVIS_PERSONA_NAME")!.default, "Jarvis");
    assert.equal(specFor("JARVIS_USER_TITLE")!.default, "sir");
    assert.equal(validateEnvValue(specFor("JARVIS_USER_TITLE")!, ""), undefined);
});

test("setup wizard (scripted): server, key, provider, models, roles, features", async () => {
    await sandbox(async s => {
        const dataDir = process.env.JARVIS_DATA_DIR!;
        const ui = createScriptedPrompter([
            dataDir,                       // data dir
            "127.0.0.1",                   // host
            "4200",                        // PORT
            false, "",                     // TRUST_PROXY, CORS_ORIGINS
            "openai-compatible",           // provider type
            "http://127.0.0.1:1234/v1",    // base url (Ollama probe fails in the mock)
            "",                            // api key (blank = none)
            "lm",                          // provider id
            ["chat-a", "chat-b"],          // models to add
            false,                         // add another provider?
            "lm/chat-a", "lm/chat-b", "lm/chat-b" /* embedding: any */, "__none__", // roles
            true,                          // remove placeholder default provider
            ["searxng"],                   // features
            "http://searx.local:8080",     // JARVIS_SEARXNG_URL
        ]);
        const models = modelsFetch(["chat-a", "chat-b"]);
        const noOllama: FetchLike = (url, init) => (url.endsWith("/api/version") ? failingFetch(url, init) : models(url, init));
        const r = await s.run(["setup"], { ui, base: { fetchImpl: noOllama } });
        assert.equal(r.code, 0, r.err);
        assert.equal(ui.remaining(), 0);
        const env = parseEnvText(readFileSync(s.env, "utf-8"));
        assert.equal(env.HOST, "127.0.0.1");
        assert.equal(env.PORT, "4200");
        assert.match(env.JARVIS_MASTER_KEY, /^jvs_/);
        assert.equal(env.JARVIS_SEARXNG_URL, "http://searx.local:8080");
        const cfg = JSON.parse(readFileSync(s.config, "utf-8"));
        assert.deepEqual(cfg.providers.map((p: any) => p.id), ["lm"]);
        assert.equal(cfg.roles.fast, "lm/chat-a");
        assert.equal(cfg.defaultProvider, "lm");
    });
});

test("every setting the server reads is in the catalog, so `jarvis config` and doctor know it", () => {
    const { readdirSync, statSync } = require("node:fs") as typeof import("node:fs");
    const files: string[] = [];
    const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
            const path = join(dir, name);
            if (name === "tests" || name === "logs") continue;
            if (statSync(path).isDirectory()) walk(path); else if (name.endsWith(".ts")) files.push(path);
        }
    };
    walk(join(__dirname, ".."));
    const found = new Set<string>();
    for (const f of files) {
        for (const m of readFileSync(f, "utf-8").matchAll(/["'`]((?:JARVIS|TTS|STT|VOICE|PM|AI|GOOGLE|SMTP|OLLAMA|REDIS)_[A-Z0-9_]+)["'`]/g)) found.add(m[1]);
        for (const m of readFileSync(f, "utf-8").matchAll(/env\.((?:JARVIS|TTS|STT|VOICE|PM|AI|GOOGLE|SMTP|OLLAMA|REDIS)_[A-Z0-9_]+)/g)) found.add(m[1]);
    }
    const internal = new Set(["AI_ERROR", "TTS_UNAVAILABLE", "STT_UNAVAILABLE", "STT_FAILED", "VOICE_ERROR"]);
    const missing = [...found].filter(k => !specFor(k) && !internal.has(k) && !k.endsWith("_"));
    assert.deepEqual(missing, [], `add these to src/cli/envCatalog.ts: ${missing.join(", ")}`);
});

test("status reports a reachable server, an unreachable one and the supervisor state", async () => {
    await sandbox(async s => {
        let asked = "";
        const up: FetchLike = async url => { asked = url; return { ok: true, status: 200, statusText: "OK", body: null, json: async () => ({ status: "ok", uptime: 42.4, connections: 2 }), text: async () => "" }; };
        const ok = await s.run(["status", "--json"], { base: { fetchImpl: up } });
        assert.equal(ok.code, 0);
        assert.equal(asked, "http://127.0.0.1:3000/health");
        assert.deepEqual({ running: JSON.parse(ok.out).running, up: JSON.parse(ok.out).uptimeSeconds, c: JSON.parse(ok.out).connections }, { running: true, up: 42, c: 2 });

        writeFileSync(s.env, "PORT=4100\nHOST=192.168.1.5\n");
        await s.run(["status"], { base: { fetchImpl: up } });
        assert.equal(asked, "http://192.168.1.5:4100/health");

        const down = await s.run(["status"], { base: { fetchImpl: failingFetch } });
        assert.equal(down.code, 1);
        assert.match(down.out, /not reachable/);
        assert.match(down.out, /Process manager: not running/);

        mkdirSync(join(s.dir, "data", "run"), { recursive: true });
        writeFileSync(join(s.dir, "data", "run", "pm.status.json"), JSON.stringify({ pid: process.pid, state: "running", restartCount: 3 }));
        const sup = JSON.parse((await s.run(["status", "--json"], { base: { fetchImpl: failingFetch } })).out).supervisor;
        assert.deepEqual(sup, { pid: process.pid, state: "running", alive: true, restartCount: 3 });
        assert.match((await s.run(["--help"])).out, /status /);
    });
});

test("the prompt library is only imported lazily, and only types are imported at the top", () => {
    const sources = ["ui.ts", "index.ts", join("commands", "menu.ts"), join("commands", "setup.ts")].map(f => readFileSync(join(__dirname, "..", "..", "cli", f), "utf-8"));
    for (const src of sources) assert.doesNotMatch(src, /^import (?!type)[^\n]*from "@clack\/prompts"/m);
    assert.match(sources[0], /await import\("@clack\/prompts"\)/);
});

test("non-interactive commands never load the prompt library", () => {
    const { spawnSync } = require("node:child_process") as typeof import("node:child_process");
    const dir = mkdtempSync(join(tmpdir(), "jarvis-noclack-"));
    const blocker = join(dir, "block.cjs");
    writeFileSync(blocker, `const M = require("node:module"); const load = M._load; M._load = function (request, ...rest) { if (request.startsWith("@clack/")) throw new Error("clack was loaded"); return load.call(this, request, ...rest); };`);
    const entry = join(__dirname, "..", "..", "cli", "index.ts");
    const tsx = require.resolve("tsx/cli");
    const env = { ...process.env, JARVIS_DATA_DIR: join(dir, "data"), JARVIS_ENV_PATH: join(dir, ".env"), JARVIS_CONFIG_PATH: join(dir, "cfg.json") };
    const run = (...args: string[]) => spawnSync(process.execPath, ["--require", blocker, tsx, entry, ...args], { env, encoding: "utf-8", timeout: 60000 });
    const help = run("--help");
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage: jarvis/);
    const listed = run("config", "list", "--json");
    assert.equal(listed.status, 0, listed.stderr);
    assert.ok(Array.isArray(JSON.parse(listed.stdout).settings ?? JSON.parse(listed.stdout)) || typeof JSON.parse(listed.stdout) === "object");
});

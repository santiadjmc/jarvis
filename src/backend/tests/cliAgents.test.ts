import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { main } from "../../cli/index";
import { createScriptedPrompter } from "../../cli/ui";
import { ENV_BY_KEY, validateEnvValue } from "../../cli/envCatalog";
import { parseEnvText } from "../config/envFile";
import { closeDb } from "../db/connection";
import { repos } from "../db/repositories";
import { reloadAgents } from "../agent/Subagent/agentRegistry";

const KEYS = ["JARVIS_DATA_DIR", "JARVIS_ENV_PATH", "JARVIS_CONFIG_PATH", "JARVIS_DB_PATH", "JARVIS_MASTER_KEY", "AI_API_KEY", "AI_BASE_URL", "AI_MODEL", "AI_DEEP_MODEL", "JARVIS_MAX_SUBAGENTS", "JARVIS_SUBAGENT_QUEUE_MAX", "JARVIS_SUBAGENT_TIMEOUT_MS", "JARVIS_SUBAGENT_MAX_DEPTH", "EDITOR", "VISUAL"];

interface Sandbox { dir: string; env: string; agents: string; backups: string; run(args: string[], extra?: Parameters<typeof main>[1]): Promise<{ code: number; out: string; err: string }> }

async function sandbox(fn: (s: Sandbox) => Promise<void>): Promise<void> {
    const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
    const dir = mkdtempSync(join(tmpdir(), "jarvis-cli-agents-"));
    for (const k of KEYS) delete process.env[k];
    process.env.JARVIS_DATA_DIR = join(dir, "data");
    process.env.JARVIS_ENV_PATH = join(dir, ".env");
    writeFileSync(join(dir, ".env"), "# Server\nPORT=3000\n");
    closeDb();
    reloadAgents();
    const s: Sandbox = {
        dir, env: join(dir, ".env"), agents: join(dir, "data", "agents"), backups: join(dir, "data", "backups"),
        async run(args, extra = {}) {
            let out = "", err = "";
            const code = await main(args, { ui: null, stdout: x => { out += x; }, stderr: x => { err += x; }, ...extra });
            return { code, out, err };
        },
    };
    try { await fn(s); } finally {
        closeDb();
        for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
        reloadAgents();
    }
}

const json = (r: { out: string }) => JSON.parse(r.out);

test("agents list shows bundled agents; `subagents` is an alias", async () => {
    await sandbox(async s => {
        const r = await s.run(["agents", "list", "--json"]);
        assert.equal(r.code, 0);
        const j = json(r);
        const ids = j.agents.map((a: any) => a.id);
        assert.ok(ids.includes("researcher") && ids.includes("developer"));
        assert.ok(j.agents.every((a: any) => a.source === "bundled"));
        assert.deepEqual(j.invalidFiles, []);
        const human = await s.run(["subagents"]);
        assert.equal(human.code, 0);
        assert.match(human.out, /researcher/);
    });
});

test("agents create/show/edit/duplicate/delete via flags, with backups and restart notice", async () => {
    await sandbox(async s => {
        const c = await s.run(["agents", "create", "scout", "--name", "Scout", "--description", "Finds things", "--model", "role:fast", "--prompt", "Be brief.\nBe fast.", "--allow", "get_time,calculate", "--deny", "calculate", "--max-steps", "7", "--timeout-ms", "30000", "--temperature", "0.3", "--json"]);
        assert.equal(c.code, 0, c.err);
        const cj = json(c);
        assert.equal(cj.restartNeeded, true);
        assert.equal(cj.created.source, "user");
        const file = join(s.agents, "scout.json");
        const onDisk = JSON.parse(readFileSync(file, "utf-8"));
        assert.deepEqual(onDisk.tools, { allow: ["get_time", "calculate"], deny: ["calculate"] });
        assert.equal(onDisk.maxSteps, 7);
        assert.equal(onDisk.systemPrompt, "Be brief.\nBe fast.");
        assert.equal(onDisk.canSpawn, false);

        const dup = await s.run(["agents", "create", "scout", "--name", "x", "--description", "y"]);
        assert.equal(dup.code, 2);
        assert.match(dup.err, /already exists/);

        const show = json(await s.run(["agents", "show", "scout", "--json"]));
        assert.equal(show.agent.model, "role:fast");
        assert.equal(show.agent.file, file);
        assert.match((await s.run(["agents", "show", "scout"])).out, /Be brief/);

        const e = await s.run(["agents", "edit", "scout", "--name", "Scout 2", "--allow", "get_time", "--clear", "temperature,fallback", "--can-spawn", "--json"]);
        assert.equal(e.code, 0, e.err);
        const after = JSON.parse(readFileSync(file, "utf-8"));
        assert.equal(after.name, "Scout 2");
        assert.deepEqual(after.tools, { allow: ["get_time"], deny: ["calculate"] });
        assert.equal(after.temperature, undefined);
        assert.equal(after.canSpawn, true);
        assert.equal(after.maxSteps, 7);
        // backup of the previous version was taken before the write
        const bk = readdirSync(join(s.backups, "agents"));
        assert.equal(bk.length, 1);
        assert.equal(JSON.parse(readFileSync(join(s.backups, "agents", bk[0]), "utf-8")).name, "Scout");

        // switching from a model to a role (and back) drops the stale field
        assert.equal((await s.run(["agents", "edit", "scout", "--role", "deep"])).code, 0);
        const roleSwitch = JSON.parse(readFileSync(file, "utf-8"));
        assert.equal(roleSwitch.role, "deep");
        assert.equal(roleSwitch.model, undefined);

        assert.equal((await s.run(["agents", "edit", "scout"])).code, 2, "nothing to change");
        assert.equal((await s.run(["agents", "edit", "scout", "--max-steps", "0"])).code, 2, "validation error");
        assert.equal((await s.run(["agents", "edit", "nope", "--name", "x"])).code, 2);

        const d = await s.run(["agents", "duplicate", "scout", "scout2", "--json"]);
        assert.equal(d.code, 0, d.err);
        assert.equal(json(d).created.name, "Scout 2 (copy)");
        assert.ok(existsSync(join(s.agents, "scout2.json")));

        assert.equal((await s.run(["agents", "delete", "scout2"])).code, 2, "needs --yes");
        const del = await s.run(["agents", "delete", "scout2", "--yes", "--json"]);
        assert.equal(del.code, 0, del.err);
        assert.equal(json(del).restoredBundled, false);
        assert.ok(!existsSync(join(s.agents, "scout2.json")));
        assert.equal(readdirSync(join(s.backups, "agents")).filter(f => f.startsWith("scout2")).length, 1);
    });
});

test("creating or editing a bundled agent makes an override; deleting it restores the bundled one", async () => {
    await sandbox(async s => {
        const e = await s.run(["agents", "edit", "researcher", "--prompt", "Custom persona", "--json"]);
        assert.equal(e.code, 0, e.err);
        assert.equal(json(e).updated.source, "user");
        assert.equal(json(e).updated.overridesBundled, true);
        const list = json(await s.run(["agents", "list", "--json"]));
        assert.equal(list.agents.find((a: any) => a.id === "researcher").source, "user");

        const human = await s.run(["agents", "delete", "researcher", "--yes"]);
        assert.equal(human.code, 0, human.err);
        assert.match(human.out, /bundled agent "researcher" is active again/);
        assert.equal(json(await s.run(["agents", "show", "researcher", "--json"])).agent.source, "bundled");

        const bundledDelete = await s.run(["agents", "delete", "researcher", "--yes"]);
        assert.equal(bundledDelete.code, 2);
        assert.match(bundledDelete.err, /not user-defined/);
    });
});

test("agents validate and list report invalid files; unknown tools warn", async () => {
    await sandbox(async s => {
        mkdirSync(s.agents, { recursive: true });
        writeFileSync(join(s.agents, "broken.json"), JSON.stringify({ id: "broken", name: "B" }));
        writeFileSync(join(s.agents, "garbage.json"), "{nope");
        const list = json(await s.run(["agents", "list", "--json"]));
        assert.deepEqual(list.invalidFiles.map((f: any) => f.file).sort(), ["broken.json", "garbage.json"]);
        const v = await s.run(["agents", "validate", "--json"]);
        assert.equal(v.code, 1);
        assert.equal(json(v).ok, false);

        const c = await s.run(["agents", "create", "t", "--name", "T", "--description", "D", "--allow", "definitely_not_a_tool", "--json"]);
        assert.equal(c.code, 0, c.err);
        assert.ok(json(c).warnings.some((w: string) => /unknown tool/.test(w)));

        const file = join(s.dir, "candidate.json");
        writeFileSync(file, JSON.stringify({ id: "ok", name: "Ok", description: "fine" }));
        assert.equal((await s.run(["agents", "validate", "--file", file])).code, 0);
        writeFileSync(file, JSON.stringify({ id: "bad id!", name: "", description: "x" }));
        assert.equal((await s.run(["agents", "validate", "--file", file])).code, 1);
        assert.equal((await s.run(["agents", "validate", "researcher"])).code, 0);
    });
});

test("agents create reads the prompt from a file and from stdin; bad numbers are usage errors", async () => {
    await sandbox(async s => {
        const pf = join(s.dir, "p.md");
        writeFileSync(pf, "From file\n\n");
        assert.equal((await s.run(["agents", "create", "a1", "--name", "A", "--description", "D", "--prompt-file", pf])).code, 0);
        assert.equal(JSON.parse(readFileSync(join(s.agents, "a1.json"), "utf-8")).systemPrompt, "From file");
        assert.equal((await s.run(["agents", "create", "a2", "--name", "A", "--description", "D", "--prompt-stdin"], { base: { readStdin: async () => "From stdin\n" } })).code, 0);
        assert.equal(JSON.parse(readFileSync(join(s.agents, "a2.json"), "utf-8")).systemPrompt, "From stdin");
        assert.equal((await s.run(["agents", "create", "a3", "--name", "A", "--description", "D", "--max-steps", "many"])).code, 2);
        assert.equal((await s.run(["agents", "create", "--name", "A", "--description", "D"])).code, 2);
    });
});

test("agents runs lists, filters and shows runs from the database", async () => {
    await sandbox(async s => {
        const r = repos().subagentRuns;
        const a = r.create({ agent: "researcher", task: "Find the thing", model: "m1", createdAt: 1_000 });
        r.markRunning(a.id, 2_000);
        r.finish(a.id, "succeeded", { result: "Found it", steps: 3, promptTokens: 10, completionTokens: 5 }, 5_000);
        const b = r.create({ agent: "developer", task: "Break the thing", createdAt: 3_000 });
        r.finish(b.id, "failed", { error: "boom" }, 4_000);

        const all = json(await s.run(["agents", "runs", "--json"]));
        assert.deepEqual(all.runs.map((x: any) => x.agent), ["developer", "researcher"]);
        assert.deepEqual(json(await s.run(["agents", "runs", "--status", "failed", "--json"])).runs.map((x: any) => x.id), [b.id]);
        assert.deepEqual(json(await s.run(["agents", "runs", "--agent", "Researcher", "--json"])).runs.map((x: any) => x.id), [a.id]);
        assert.equal(json(await s.run(["agents", "runs", "--limit", "1", "--json"])).runs.length, 1);
        assert.equal((await s.run(["agents", "runs", "--status", "bogus"])).code, 2);

        const show = await s.run(["agents", "runs", "show", a.id.slice(0, 8)]);
        assert.equal(show.code, 0, show.err);
        assert.match(show.out, /Found it/);
        assert.match(show.out, /tokens 10 in \/ 5 out/);
        assert.match((await s.run(["agents", "runs", "show", b.id])).out, /error: boom/);
        assert.equal(json(await s.run(["agents", "runs", "show", a.id, "--json"])).run.result, "Found it");
        assert.equal((await s.run(["agents", "runs", "show", "zzzzzz"])).code, 2);
        assert.match((await s.run(["agents", "runs", "--status", "running"])).out, /No subagent runs/);
    });
});

test("agents settings reads, validates, writes (with backup) and unsets the JARVIS_SUBAGENT_* env vars", async () => {
    await sandbox(async s => {
        const initial = json(await s.run(["agents", "settings", "--json"]));
        assert.deepEqual(initial.settings.map((x: any) => [x.name, x.value, x.source]), [
            ["max-concurrent", "3", "default"], ["queue-max", "10", "default"], ["timeout", "600000", "default"], ["max-depth", "2", "default"] ]);
        const set = await s.run(["agents", "settings", "--max-concurrent", "5", "--max-depth", "1", "--timeout-ms", "120000", "--json"]);
        assert.equal(set.code, 0, set.err);
        assert.equal(json(set).restartNeeded, true);
        const env = parseEnvText(readFileSync(s.env, "utf-8"));
        assert.equal(env.JARVIS_MAX_SUBAGENTS, "5");
        assert.equal(env.JARVIS_SUBAGENT_MAX_DEPTH, "1");
        assert.equal(env.JARVIS_SUBAGENT_TIMEOUT_MS, "120000");
        assert.ok(readFileSync(s.env, "utf-8").startsWith("# Server\nPORT=3000\n"));
        assert.equal(readdirSync(s.backups).filter(f => f.startsWith(".env.")).length, 1);

        assert.equal((await s.run(["agents", "settings", "--max-concurrent", "0"])).code, 2);
        assert.equal((await s.run(["agents", "settings", "--timeout-ms", "10"])).code, 2);
        assert.equal(parseEnvText(readFileSync(s.env, "utf-8")).JARVIS_MAX_SUBAGENTS, "5");

        const un = await s.run(["agents", "settings", "unset", "max-depth", "--json"]);
        assert.equal(un.code, 0, un.err);
        assert.equal(parseEnvText(readFileSync(s.env, "utf-8")).JARVIS_SUBAGENT_MAX_DEPTH, undefined);
        assert.equal((await s.run(["agents", "settings", "unset", "bogus"])).code, 2);
    });
});

test("env catalog knows the subagent settings", () => {
    for (const k of ["JARVIS_MAX_SUBAGENTS", "JARVIS_SUBAGENT_QUEUE_MAX", "JARVIS_SUBAGENT_TIMEOUT_MS", "JARVIS_SUBAGENT_MAX_DEPTH"]) {
        const spec = ENV_BY_KEY.get(k);
        assert.ok(spec, k);
        assert.equal(validateEnvValue(spec!, spec!.default!), undefined);
    }
});

test("interactive wizard creates an agent (model picker, tool picker, typed prompt) and the menu entry works", async () => {
    await sandbox(async s => {
        // models come from the config file
        assert.equal((await s.run(["providers", "add", "--type", "openai-compatible", "--id", "ollama", "--base-url", "http://127.0.0.1:11434/v1", "--no-key", "--no-models", "--offline", "--yes"])).code, 0);
        assert.equal((await s.run(["models", "add", "ollama/llama3.2"])).code, 0);
        const ui = createScriptedPrompter([
            "wiz", "Wizard", "Does wizard things",   // id, name, description
            "ollama/llama3.2",                         // model
            "role:deep",                               // fallback
            "lines", "You are a wizard.", "Cast spells.", "", // system prompt
            "allow", ["get_time", "calculate"],        // tools: allow list
            [],                                        // deny
            "9", "", "0.5",                            // maxSteps, timeout (blank), temperature
            false,                                     // canSpawn
        ]);
        const r = await s.run(["agents", "create"], { ui });
        assert.equal(r.code, 0, r.err);
        assert.equal(ui.remaining(), 0);
        const def = JSON.parse(readFileSync(join(s.agents, "wiz.json"), "utf-8"));
        assert.deepEqual(def, {
            id: "wiz", name: "Wizard", description: "Does wizard things", model: "ollama/llama3.2", fallbackModel: "role:deep",
            systemPrompt: "You are a wizard.\nCast spells.", tools: { allow: ["get_time", "calculate"] }, maxSteps: 9, temperature: 0.5, canSpawn: false,
        });

        // delete through the menu warns that an override restores the bundled agent
        const del = createScriptedPrompter(["delete", "wiz", true, "back"]);
        const m = await s.run(["agents"], { ui: del });
        assert.equal(m.code, 0, m.err);
        assert.ok(!existsSync(join(s.agents, "wiz.json")));
        assert.ok(del.log.some(l => l.startsWith("confirm: Delete user agent \"wiz\"")));

        // declining the confirmation keeps the file
        await s.run(["agents", "create", "keep", "--name", "K", "--description", "D"]);
        const decline = createScriptedPrompter(["delete", "keep", false, "back"]);
        await s.run(["agents"], { ui: decline });
        assert.ok(existsSync(join(s.agents, "keep.json")));
    });
});

test("the main menu no longer says 'coming soon' and routes to the subagents menu", async () => {
    await sandbox(async s => {
        const ui = createScriptedPrompter(["subagents", "back", "exit"]);
        const r = await s.run([], { ui });
        assert.equal(r.code, 0, r.err);
        assert.equal(ui.remaining(), 0);
        assert.ok(!readFileSync(join(__dirname, "..", "..", "cli", "commands", "menu.ts"), "utf-8").includes("coming soon"));
    });
});

import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import toolRegistry from "../tools/registry";
import { TOOL_CATEGORIES } from "../types/agent";
import subagentTools from "../tools/implementations/subagents";
import calendarTools from "../tools/implementations/calendar";
import emailTools from "../tools/implementations/email";
import gmailTools from "../tools/implementations/gmail";
import googleCalendarTools from "../tools/implementations/googleCalendar";
import deviceTools from "../tools/deviceTools";
import pcTools, { pcToolCapabilities } from "../tools/pcTools";
import { subagentManager } from "../agent/Subagent/subagentRunner";


function allSpecs() {
    const names = toolRegistry.categories();
    return Object.values(names).flat().map(n => toolRegistry.get(n)!).filter(Boolean);
}

test("categories come from one list and every advertised tool belongs to one", () => {
    const grouped = toolRegistry.categories();
    assert.deepEqual(Object.keys(grouped).sort(), [...TOOL_CATEGORIES].sort());
    for (const spec of allSpecs()) assert.ok((TOOL_CATEGORIES as readonly string[]).includes(spec.category), spec.name);
});

test("subagent tools have their own category instead of posing as schedule tools", () => {
    for (const t of subagentTools) assert.equal(t.category, "agent", t.name);
    const grouped = toolRegistry.categories();
    for (const name of ["delegate_task", "list_agents", "get_subagent_result", "get_subagent_status", "cancel_subagent"]) {
        assert.ok(grouped.agent.includes(name), name);
        assert.ok(!grouped.schedule.includes(name), name);
    }
});

test("no tool can hold a conversation turn for more than about five minutes", () => {
    const specs = [...subagentTools, ...deviceTools, ...pcTools, ...calendarTools, ...emailTools];
    for (const spec of specs) assert.ok(spec.timeoutMs <= 310_000, `${spec.name}: ${spec.timeoutMs}`);
});

test("device tools that open apps or play media need approval", () => {
    const byName = new Map(deviceTools.map(t => [t.name, t]));
    assert.equal(byName.get("device_launch_app")!.requiresApproval, true);
    assert.equal(byName.get("device_play_music")!.requiresApproval, true);
    assert.equal(byName.get("device_get_time")!.requiresApproval, false);
});

test("pc tools run on the device, each with its own capability", () => {
    assert.deepEqual(pcTools.map(t => t.capability).sort(), [...pcToolCapabilities].sort());
    for (const spec of pcTools) {
        assert.equal(spec.runtime, "device", spec.name);
        assert.match(spec.name, /^pc_/);
        assert.ok(spec.parameters.properties.device, spec.name);
        assert.ok(toolRegistry.has(spec.name), spec.name);
    }
});

test("pc tools that act on the desktop need approval, playback and volume do not", () => {
    const byName = new Map(pcTools.map(t => [t.name, t]));
    for (const name of ["pc_lock_screen", "pc_windows", "pc_launch", "pc_notify"]) {
        assert.equal(byName.get(name)!.requiresApproval, true, name);
    }
    for (const name of ["pc_media", "pc_volume"]) {
        assert.equal(byName.get(name)!.requiresApproval, false, name);
    }
});

test("descriptions tell overlapping tools apart", () => {
    const text = (specs: Array<{ name: string; description: string }>, name: string) => String(specs.find(s => s.name === name)!.description);
    assert.match(text(calendarTools, "create_event"), /local calendar/);
    assert.match(text(calendarTools, "create_event"), /google_calendar_create_event/);
    assert.match(text(calendarTools, "list_events"), /google_calendar_list_events/);
    assert.match(text(emailTools, "send_email"), /gmail_send/);
    assert.match(text(gmailTools, "gmail_send"), /send_email/);
    assert.match(text(googleCalendarTools, "google_calendar_create_event"), /create_event/);
});

test("Google tools are only offered once an account is connected", () => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-gtools-"));
    const prev = process.env.JARVIS_DATA_DIR;
    process.env.JARVIS_DATA_DIR = dir;
    try {
        const googleNames = ["gmail_list_messages", "gmail_send", "google_calendar_list_events", "google_drive_list_files", "youtube_search"];
        for (const name of googleNames) assert.equal(toolRegistry.advertised(name), false, `${name} hidden without an account`);
        assert.equal(toolRegistry.advertised("google_account_status"), true);
        assert.equal(toolRegistry.advertised("create_event"), true);
        assert.equal(toolRegistry.advertised("send_email"), true);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "google_tokens.json"), JSON.stringify({ refresh_token: "r", savedAt: Date.now() }));
        for (const name of googleNames) assert.equal(toolRegistry.advertised(name), true, `${name} offered once connected`);
    } finally {
        if (prev === undefined) delete process.env.JARVIS_DATA_DIR; else process.env.JARVIS_DATA_DIR = prev;
        rmSync(dir, { recursive: true, force: true });
    }
});

test("delegate_task in sync mode gives up waiting after five minutes and hands back the run id", async t => {
    subagentManager.setExecutor(() => new Promise(() => {}));
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const delegate = subagentTools.find(s => s.name === "delegate_task")!;
    const pending = delegate.execute({ instructions: "think for ever", mode: "sync" }, { clientId: "c-sync", requestId: "r-sync" });
    await new Promise<void>(resolve => setImmediate(resolve));
    t.mock.timers.tick(300_000);
    const result = await pending;
    t.mock.timers.reset();
    assert.equal(result.success, true);
    const data = result.data as { runId: string; stillRunning: boolean; status: string; note: string };
    assert.equal(data.stillRunning, true);
    assert.ok(["running", "queued"].includes(data.status));
    assert.match(data.note, /get_subagent_result/);
    subagentManager.cancel(data.runId);
});

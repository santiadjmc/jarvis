import { chatTool, openClient, startRig, type Rig } from "./awarenessWsHarness";
import assert from "node:assert/strict";
import test, { after, afterEach, before } from "node:test";
import { awareness, ownerActionRunner, resetAwarenessForTests } from "../awareness/engine";
import { harness } from "./awarenessHarness";
import { awarenessStore } from "../awareness/store";
import { setAutonomy } from "../agent/autonomy";
import { listToolAudit } from "../audit/toolAudit";
import { getDb } from "../db/connection";

let rig: Rig;

before(async () => {
    rig = await startRig();
});

after(async () => {
    resetAwarenessForTests();
    await rig?.stop();
});

afterEach(() => {
    setAutonomy("ask", "test");
    getDb().exec("DELETE FROM alerts; DELETE FROM events; DELETE FROM watchers;");
});

const open = (opts: Parameters<typeof openClient>[1] = {}) => openClient(rig.url, opts);

test("creating a watcher asks the owner even in full autonomy, and nothing is created on denial", async () => {
    setAutonomy("full", "test");
    const s = await open({ hello: false });
    const args = { name: "Docs site", kind: "http", spec: { url: "https://docs.example/health" } };
    const denied = chatTool(s, "watcher_create", args);
    const call = await s.waitFor("tool_call", m => m.tool === "watcher_create");
    assert.equal(call.approvalRequired, true);
    s.client.send({ type: "tool_response", requestId: call.requestId, callId: call.callId, action: "deny" });
    await denied;
    assert.equal(awareness().store.listWatchers().length, 0);
    s.frames.length = 0;
    const approved = chatTool(s, "watcher_create", args);
    const second = await s.waitFor("tool_call", m => m.tool === "watcher_create");
    assert.equal(second.approvalRequired, true);
    s.client.send({ type: "tool_response", requestId: second.requestId, callId: second.callId, action: "approve" });
    await approved;
    const made = awareness().store.listWatchers();
    assert.equal(made.length, 1);
    assert.equal(made[0].origin, "user");
    assert.equal(made[0].breakQuiet, false);
    const audit = listToolAudit({ tool: "watcher_create", limit: 3 });
    assert.deepEqual(audit.map(a => a.approval).sort(), ["denied", "user"]);
    s.client.close();
});

test("editing and removing a watcher also asks every time in full autonomy", async () => {
    setAutonomy("full", "test");
    const w = awareness().store.insertWatcher({ name: "Docs", kind: "ping", spec: { host: "docs.example" }, intervalMs: 30_000 });
    const s = await open({ hello: false });
    const edit = chatTool(s, "watcher_update", { id: w.id, urgency: "interrupt" });
    const call = await s.waitFor("tool_call", m => m.tool === "watcher_update");
    assert.equal(call.approvalRequired, true);
    s.client.send({ type: "tool_response", requestId: call.requestId, callId: call.callId, action: "deny" });
    await edit;
    assert.equal(awareness().store.getWatcher(w.id)!.defaultUrgency, 2);
    s.frames.length = 0;
    const remove = chatTool(s, "watcher_remove", { id: w.id });
    const rm = await s.waitFor("tool_call", m => m.tool === "watcher_remove");
    assert.equal(rm.approvalRequired, true);
    s.client.send({ type: "tool_response", requestId: rm.requestId, callId: rm.callId, action: "deny" });
    await remove;
    assert.ok(awareness().store.getWatcher(w.id));
    s.client.close();
});

test("reading the watcher list needs no approval", async () => {
    setAutonomy("full", "test");
    awareness().store.insertWatcher({ name: "Docs", kind: "ping", spec: { host: "docs.example" }, intervalMs: 30_000 });
    const s = await open({ hello: false });
    const end = await chatTool(s, "watcher_list", {});
    assert.match(end.fullResponse, /Docs/);
    const call = s.frames.find(f => f.type === "tool_call" && f.tool === "watcher_list") as any;
    assert.equal(call.approvalRequired, false);
    s.client.close();
});

test("the action runner refuses device tools and tools that always need the owner", async () => {
    const h = harness();
    const run = ownerActionRunner();
    const w = h.watcher({ id: "aw" });
    const alert = { id: "a" } as any;
    await run(w, { tool: "watcher_create", on: "alert", params: { name: "x", kind: "port", spec: { host: "h", port: 1 } } }, alert);
    await run(w, { tool: "device_vibrate", on: "alert", params: {} }, alert);
    await run(w, { tool: "no_such_tool", on: "alert", params: {} }, alert);
    assert.equal(awarenessStore().listWatchers().length, 0);
});

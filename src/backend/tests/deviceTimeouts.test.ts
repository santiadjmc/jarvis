import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import resultBroker from "../tools/ResultBroker";
import {
    APPROVAL_SLACK_MS,
    APPROVAL_TIMEOUT_MS,
    DEVICE_TOOL_TIMEOUT_MS,
    NO_APPROVAL_ERROR,
    NO_RESPONSE_ERROR,
    NOTIFY_WAIT_SLACK_MS,
    deviceWaitMs,
    notifyExtraWaitMs,
} from "../tools/timeouts";

test("the device wait outlasts a full approval window", () => {
    assert.equal(APPROVAL_TIMEOUT_MS, 60_000);
    assert.equal(deviceWaitMs(false), DEVICE_TOOL_TIMEOUT_MS);
    assert.ok(deviceWaitMs(true) >= APPROVAL_TIMEOUT_MS + APPROVAL_SLACK_MS + DEVICE_TOOL_TIMEOUT_MS);
    assert.ok(deviceWaitMs(true) > APPROVAL_TIMEOUT_MS);
});

test("an unapproved device call reports that nobody approved it", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const requestId = crypto.randomUUID();
    const pending = resultBroker.wait(requestId, "call_na", crypto.randomUUID(), deviceWaitMs(true), undefined, "dev-na", "key-a", true);
    t.mock.timers.tick(APPROVAL_TIMEOUT_MS + 1_000);
    t.mock.timers.tick(deviceWaitMs(true));
    const outcome = await pending;
    assert.equal(outcome.success, false);
    assert.equal(outcome.error, NO_APPROVAL_ERROR);
    assert.match(String(outcome.error), /approv/);
    assert.doesNotMatch(String(outcome.error), /did not respond/);
});

test("the broker does not fire before the approval window can finish", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const requestId = crypto.randomUUID();
    const conn = crypto.randomUUID();
    const pending = resultBroker.wait(requestId, "call_late_ok", conn, deviceWaitMs(true), undefined, "dev-late-ok", "key-a", true);
    t.mock.timers.tick(APPROVAL_TIMEOUT_MS - 1_000);
    assert.equal(
        resultBroker.resolve(conn, requestId, "call_late_ok", { success: true, data: "done" }, "dev-late-ok", "key-a"),
        "accepted",
    );
    assert.equal((await pending).data, "done");
});

test("a call that needs no approval keeps the offline wording", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const requestId = crypto.randomUUID();
    const pending = resultBroker.wait(requestId, "call_off", crypto.randomUUID(), deviceWaitMs(false), undefined, "dev-off", "key-a", false);
    t.mock.timers.tick(deviceWaitMs(false));
    const outcome = await pending;
    assert.equal(outcome.error, NO_RESPONSE_ERROR);
    assert.match(String(outcome.error), /did not respond in time/);
});

test("a second result for a settled call is ignored and the first one stands", async () => {
    const requestId = crypto.randomUUID();
    const conn = crypto.randomUUID();
    const pending = resultBroker.wait(requestId, "call_twice", conn, deviceWaitMs(true), undefined, "dev-twice", "key-a", true);
    assert.equal(resultBroker.resolve(conn, requestId, "call_twice", { success: true, data: { ok: true } }, "dev-twice", "key-a"), "accepted");
    assert.equal(resultBroker.resolve(conn, requestId, "call_twice", { success: false, error: "Approval expired: nobody approved this request in time" }, "dev-twice", "key-a"), "duplicate");
    const outcome = await pending;
    assert.equal(outcome.success, true);
    assert.deepEqual(outcome.data, { ok: true });
});

test("a pc_notify that waits for an answer is given the wait plus slack", () => {
    const params = { title: "t", actions: [{ id: "a", label: "A" }], waitSeconds: 90 };
    const extra = notifyExtraWaitMs("pc_notify", params);
    assert.equal(extra, 90_000 + NOTIFY_WAIT_SLACK_MS);
    assert.ok(deviceWaitMs(false, extra) > 90_000);
    assert.equal(deviceWaitMs(true, extra), APPROVAL_TIMEOUT_MS + APPROVAL_SLACK_MS + extra);
    assert.equal(notifyExtraWaitMs("pc_notify", { ...params, waitSeconds: 500 }), 120_000 + NOTIFY_WAIT_SLACK_MS);
    assert.equal(notifyExtraWaitMs("pc_notify", { ...params, waitSeconds: 0 }), 0);
    assert.equal(notifyExtraWaitMs("pc_notify", { title: "t", waitSeconds: 90 }), 0);
    assert.equal(notifyExtraWaitMs("pc_exec", params), 0);
    assert.equal(deviceWaitMs(false, notifyExtraWaitMs("pc_notify", { ...params, waitSeconds: 10 })), DEVICE_TOOL_TIMEOUT_MS);
});

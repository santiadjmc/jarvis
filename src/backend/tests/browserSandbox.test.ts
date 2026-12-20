import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import { explainLaunchError, sandboxPlan } from "../agent/Browser/browserSession";
import { specFor } from "../../cli/envCatalog";

test("the sandbox stays on for a normal user and no warning is raised", () => {
    const plan = sandboxPlan({}, false);
    assert.equal(plan.sandboxed, true);
    assert.equal(plan.warning, null);
    assert.ok(!plan.args.includes("--no-sandbox"));
    assert.deepEqual(plan.args, ["--disable-dev-shm-usage"]);
});

test("root no longer silently disables the sandbox: it warns and keeps it on", () => {
    const plan = sandboxPlan({}, true);
    assert.equal(plan.sandboxed, true);
    assert.ok(!plan.args.includes("--no-sandbox"));
    assert.match(plan.warning!, /runs as root/);
    assert.match(plan.warning!, /JARVIS_BROWSER_NO_SANDBOX=1/);
});

test("JARVIS_BROWSER_NO_SANDBOX=1 is the explicit opt-in and always warns", () => {
    for (const root of [false, true]) {
        const plan = sandboxPlan({ JARVIS_BROWSER_NO_SANDBOX: "1" }, root);
        assert.equal(plan.sandboxed, false);
        assert.ok(plan.args.includes("--no-sandbox") && plan.args.includes("--disable-setuid-sandbox"));
        assert.match(plan.warning!, /disabled by JARVIS_BROWSER_NO_SANDBOX=1/);
    }
    assert.equal(sandboxPlan({ JARVIS_BROWSER_NO_SANDBOX: "0" }, false).sandboxed, true);
});

test("a sandbox launch failure as root explains how to fix it", () => {
    const root = sandboxPlan({}, true);
    const err = explainLaunchError(new Error("Running as root without --no-sandbox is not supported"), root);
    assert.match(err.message, /not supported/);
    assert.match(err.message, /non-root user/);
    const other = explainLaunchError(new Error("spawn chrome ENOENT"), root);
    assert.equal(other.message, "spawn chrome ENOENT");
    assert.equal(explainLaunchError(new Error("sandbox failed"), sandboxPlan({}, false)).message, "sandbox failed");
});

test("the opt-in is documented in the settings catalog", () => {
    const spec = specFor("JARVIS_BROWSER_NO_SANDBOX")!;
    assert.match(spec.description, /root/);
    assert.match(spec.description, /warning/);
});

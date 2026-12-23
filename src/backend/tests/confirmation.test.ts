import assert from "node:assert/strict";
import test from "node:test";
import { SpokenConfirmations, confirmationKey, irreversibleSummary, isAffirmative, isNegative } from "../voice/confirmation";

test("irreversible actions are recognised and harmless ones are not", () => {
    assert.equal(irreversibleSummary("delete_file", { path: "/home/me/report.txt" }), "delete the file /home/me/report.txt");
    assert.match(irreversibleSummary("send_email", { to: "bob@example.com" })!, /send an email to bob@example.com/);
    assert.match(irreversibleSummary("gmail_send", { to: "bob@example.com" })!, /send an email/);
    assert.match(irreversibleSummary("device_send_sms", { number: "+34123456789" })!, /text message/);
    assert.match(irreversibleSummary("device_send_whatsapp_message", { contact: "Ana" })!, /WhatsApp message to Ana/);
    assert.match(irreversibleSummary("forget", { id: "m1" })!, /forget the memory m1/);
    assert.match(irreversibleSummary("kill_process", { pid: 42 })!, /stop the process 42/);
    assert.match(irreversibleSummary("delete_event", { id: "e1" })!, /calendar event/);
    for (const tool of ["read_file", "list_dir", "get_weather", "create_event", "write_file", "recall", "web_search", "schedule_task"]) {
        assert.equal(irreversibleSummary(tool, { path: "/x" }), null, tool);
    }
});

test("shell commands are only irreversible when they look destructive", () => {
    for (const command of ["rm -rf /tmp/build", "sudo shutdown now", "git push --force origin main", "dd if=/dev/zero of=/dev/sda", "echo hi > /etc/hosts", "pkill node", "git reset --hard"]) {
        assert.ok(irreversibleSummary("run_command", { command }), command);
    }
    for (const command of ["ls -la", "git status", "cat notes.txt", "echo format", "df -h", "git log --oneline"]) {
        assert.equal(irreversibleSummary("run_command", { command }), null, command);
    }
});

test("an http request is irreversible unless it only reads", () => {
    assert.equal(irreversibleSummary("http_request", { url: "https://x.test", method: "GET" }), null);
    assert.equal(irreversibleSummary("http_request", { url: "https://x.test" }), null);
    assert.match(irreversibleSummary("http_request", { url: "https://pay.test/charge", method: "post" })!, /POST request to https:\/\/pay.test\/charge/);
});

test("yes and no are recognised in English and Spanish", () => {
    for (const yes of ["yes", "Yes, please", "yeah go ahead", "do it", "sure", "okay", "Sí", "sí, adelante", "claro", "hazlo", "dale", "vale"]) assert.equal(isAffirmative(yes), true, yes);
    for (const no of ["no", "No, don't", "cancel that", "never mind", "mejor no", "para", "nope"]) assert.equal(isNegative(no), true, no);
    for (const other of ["what time is it", "yesterday was fine", "notice the weather", "send it to Ana instead of Bob please, thank you very much indeed"]) assert.equal(isAffirmative(other), false, other);
    assert.equal(isAffirmative("yes, and also send it to Ana and then delete every other file in the folder"), false);
});

test("the same call is blocked until the owner has said yes, then allowed exactly once", () => {
    let now = 1000;
    const gate = new SpokenConfirmations(() => now);
    const args = { path: "/home/me/report.txt" };
    const first = gate.check("conv", "delete_file", args);
    assert.equal(first.blocked, true);
    assert.match(first.error!, /Spoken confirmation required/);
    assert.match(first.error!, /Shall I delete the file \/home\/me\/report.txt\?/);
    assert.equal(gate.check("conv", "delete_file", args).blocked, true);
    assert.equal(gate.onUtterance("conv", "yes please"), "granted");
    assert.equal(gate.check("conv", "delete_file", args).blocked, false);
    assert.equal(gate.check("conv", "delete_file", args).blocked, true);
});

test("a different target, another conversation, a no or an unrelated answer never inherits a yes", () => {
    const gate = new SpokenConfirmations();
    gate.check("a", "delete_file", { path: "/one" });
    assert.equal(gate.onUtterance("a", "yes"), "granted");
    assert.equal(gate.check("a", "delete_file", { path: "/two" }).blocked, true);
    assert.equal(gate.check("b", "delete_file", { path: "/one" }).blocked, true);
    gate.check("a", "delete_file", { path: "/three" });
    assert.equal(gate.onUtterance("a", "no, leave it"), "denied");
    assert.equal(gate.check("a", "delete_file", { path: "/three" }).blocked, true);
    gate.check("a", "delete_file", { path: "/four" });
    assert.equal(gate.onUtterance("a", "what is the weather"), "denied");
    assert.equal(gate.onUtterance("a", "yes"), "none");
    assert.equal(gate.check("a", "delete_file", { path: "/four" }).blocked, true);
});

test("a yes expires and an utterance without a pending question grants nothing", () => {
    let now = 0;
    const gate = new SpokenConfirmations(() => now);
    gate.check("conv", "send_email", { to: "bob@example.com", subject: "hi" });
    now = 60_000;
    assert.equal(gate.onUtterance("conv", "yes"), "granted");
    now = 60_000 + 3 * 60_000;
    assert.equal(gate.check("conv", "send_email", { to: "bob@example.com", subject: "hi" }).blocked, true);
    assert.equal(gate.onUtterance("other", "yes"), "none");
});

test("harmless tools pass straight through the gate and argument order does not matter", () => {
    const gate = new SpokenConfirmations();
    assert.deepEqual(gate.check("c", "read_file", { path: "/x" }), { blocked: false });
    assert.equal(confirmationKey("send_email", { to: "a", subject: "b" }), confirmationKey("send_email", { subject: "b", to: "a" }));
    assert.notEqual(confirmationKey("send_email", { to: "a" }), confirmationKey("send_email", { to: "b" }));
});

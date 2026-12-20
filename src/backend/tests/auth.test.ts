import assert from "node:assert/strict";
import test from "node:test";
import authService from "../auth/AuthService";
import { testKey } from "./authHelpers";

test("the auth service has no key management surface beyond the single configured key", () => {
    const surface = authService as unknown as Record<string, unknown>;
    for (const name of ["generateKey", "revokeKey", "listKeys", "defaultPermissions"]) assert.equal(surface[name], undefined, name);
});

test("a registered key validates with its role and permissions, and unknown keys are refused", () => {
    const key = testKey("auth-probe", "user", ["chat:send"]);
    const ok = authService.validateApiKey(key.key);
    assert.equal(ok.success, true);
    assert.equal(ok.apiKeyId, key.id);
    assert.deepEqual(ok.permissions, ["chat:send"]);
    assert.equal(authService.hasPermission(key.id, "chat:send"), true);
    assert.equal(authService.hasPermission(key.id, "tools:execute"), false);
    assert.deepEqual(authService.validateApiKey("jvs_nope"), { success: false, error: "Invalid API key" });
});

test("admin keys carry every permission through admin:*", () => {
    const admin = testKey("auth-admin", "admin");
    assert.equal(authService.hasPermission(admin.id, "config:write"), true);
    assert.equal(authService.hasPermission(admin.id, "models:switch"), true);
});

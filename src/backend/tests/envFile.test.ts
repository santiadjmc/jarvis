import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseEnvText, readEnvFile, removeEnvKey, removeEnvText, upsertEnvKey, upsertEnvText } from "../config/envFile";

const SAMPLE = "# HTTP\nPORT=3000\n\n# AI\nAI_MODEL=llama3.2 # fast\nexport AI_KEY = old\nAI_MODEL2=x\n";

test("upsert replaces in place, preserving comments, order and neighbours", () => {
    const out = upsertEnvText(SAMPLE, "PORT", "4000");
    assert.equal(out, SAMPLE.replace("PORT=3000", "PORT=4000"));
    const out2 = upsertEnvText(SAMPLE, "AI_KEY", "new");
    assert.ok(out2.includes("export AI_KEY=new\n"));
    assert.ok(out2.includes("# AI\n"));
});

test("upsert appends missing keys once, with a trailing newline", () => {
    const out = upsertEnvText("A=1", "B", "2");
    assert.equal(out, "A=1\nB=2\n");
    assert.equal(upsertEnvText("", "B", "2"), "B=2\n");
    assert.equal(upsertEnvText("A=1\n\n", "B", "2"), "A=1\n\nB=2\n");
});

test("values with spaces/quotes/hashes are quoted and round-trip", () => {
    for (const v of ["plain", "has space", 'quo"te', "a#b c", "sk-ant-api03-abc_DEF.123", "back\\slash"]) {
        const text = upsertEnvText("# c\n", "K", v);
        assert.equal(parseEnvText(text).K, v, v);
    }
});

test("upsert rejects bad names and newline injection", () => {
    assert.throws(() => upsertEnvText("", "bad name", "x"));
    assert.throws(() => upsertEnvText("", "K", "a\rb"));
    assert.equal(parseEnvText(upsertEnvText("", "K", "a\nB=evil")).B, undefined);
});

test("remove deletes only the target key, keeping comments", () => {
    const out = removeEnvText(SAMPLE, "AI_MODEL");
    assert.ok(!out.includes("AI_MODEL=llama"));
    assert.ok(out.includes("AI_MODEL2=x"));
    assert.ok(out.includes("# AI"));
    assert.equal(removeEnvText(SAMPLE, "NOPE"), SAMPLE);
});

test("CRLF files keep their line endings", () => {
    const out = upsertEnvText("A=1\r\nB=2\r\n", "A", "9");
    assert.equal(out, "A=9\r\nB=2\r\n");
});

test("file helpers are atomic, create the file with 0600 and report removals", () => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-env-"));
    const path = join(dir, ".env");
    upsertEnvKey("JARVIS_PROVIDER_X_API_KEY", "secret", path);
    assert.equal(readFileSync(path, "utf-8"), "JARVIS_PROVIDER_X_API_KEY=secret\n");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    writeFileSync(path, "# keep\n" + readFileSync(path, "utf-8"));
    upsertEnvKey("OTHER", "1", path);
    assert.deepEqual(readEnvFile(path), { JARVIS_PROVIDER_X_API_KEY: "secret", OTHER: "1" });
    assert.equal(removeEnvKey("JARVIS_PROVIDER_X_API_KEY", path), true);
    assert.equal(removeEnvKey("JARVIS_PROVIDER_X_API_KEY", path), false);
    assert.equal(readFileSync(path, "utf-8"), "# keep\nOTHER=1\n");
});

import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { logDir } from "../config/jarvisConfig";
import { logSettings } from "../managers/LogManager";
import Log from "../Log";

test("logs default to <data dir>/logs and JARVIS_LOG_DIR overrides them", () => {
    assert.equal(logDir({ JARVIS_DATA_DIR: "/data/jarvis" }), join("/data/jarvis", "logs"));
    assert.equal(logDir({ JARVIS_DATA_DIR: "/data/jarvis", JARVIS_LOG_DIR: "/var/log/jarvis" }), "/var/log/jarvis");
    assert.equal(logDir({ JARVIS_DATA_DIR: "/data/jarvis", JARVIS_LOG_DIR: "  " }), join("/data/jarvis", "logs"));
});

test("rotation keeps 14 days and 20 MB per file unless configured", () => {
    assert.deepEqual(logSettings({ JARVIS_DATA_DIR: "/d" }), { dir: join("/d", "logs"), maxFiles: "14d", maxSize: "20m" });
    assert.deepEqual(logSettings({ JARVIS_DATA_DIR: "/d", JARVIS_LOG_RETENTION_DAYS: "3", JARVIS_LOG_MAX_SIZE_MB: "5" }), { dir: join("/d", "logs"), maxFiles: "3d", maxSize: "5m" });
    assert.equal(logSettings({ JARVIS_LOG_RETENTION_DAYS: "0", JARVIS_LOG_MAX_SIZE_MB: "x" }).maxFiles, "14d");
    assert.equal(logSettings({ JARVIS_LOG_RETENTION_DAYS: "abc" }).maxSize, "20m");
});

test("the live logger writes under the data dir, not the source tree", async () => {
    Log.info("log location probe");
    await new Promise(r => setTimeout(r, 200));
    const dir = join(process.env.JARVIS_DATA_DIR!, "logs");
    assert.ok(existsSync(dir));
    assert.ok(readdirSync(dir).some(f => f.startsWith("application-")));
});

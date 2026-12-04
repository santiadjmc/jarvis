import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync, existsSync } from "fs";
import { dirname, join } from "path";
import { homedir } from "os";
import Log from "../Log";
import { runMigrations } from "./migrations";
import { migrateJsonStores } from "./jsonMigration";

export function dataDir(): string {
    return process.env.JARVIS_DATA_DIR || join(homedir(), ".local", "share", "jarvis");
}

/** `JARVIS_DB_PATH` overrides the default `<data dir>/jarvis.db`. */
export function resolveDbPath(): string {
    return process.env.JARVIS_DB_PATH?.trim() || join(dataDir(), "jarvis.db");
}

/** Opens (creating if needed) a database with Jarvis' pragmas and applies pending migrations. */
export function openDatabase(path: string): DatabaseSync {
    if (path !== ":memory:") {
        mkdirSync(dirname(path), { recursive: true });
    }
    const fresh = path === ":memory:" || !existsSync(path);
    const db = new DatabaseSync(path);
    try {
        db.exec("PRAGMA busy_timeout = 5000");
        db.exec("PRAGMA foreign_keys = ON");
        if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
        db.exec("PRAGMA synchronous = NORMAL");
        runMigrations(db);
    } catch (err) {
        db.close();
        throw err;
    }
    if (fresh && path !== ":memory:") {
        try { chmodSync(path, 0o600); } catch { /* best effort (e.g. non-POSIX fs) */ }
    }
    return db;
}

let current: { path: string; db: DatabaseSync } | null = null;

/**
 * Process-wide database. Re-resolves the path on every call so tests (and a
 * changed JARVIS_DATA_DIR) get a fresh handle; the first open of a path also
 * imports legacy JSON stores found next to it.
 */
export function getDb(): DatabaseSync {
    const path = resolveDbPath();
    if (current && current.path === path) return current.db;
    closeDb();
    const db = openDatabase(path);
    current = { path, db };
    if (process.env.JARVIS_JSON_MIGRATION !== "0") {
        try {
            migrateJsonStores(db, dataDir());
        } catch (err: any) {
            // Never block boot on the import; the JSON files stay untouched and it retries next start.
            Log.error("JSON → SQLite migration failed", err);
        }
    }
    return db;
}

export function closeDb(): void {
    if (!current) return;
    try { current.db.close(); } catch { /* already closed */ }
    current = null;
}

export { transaction } from "./util";

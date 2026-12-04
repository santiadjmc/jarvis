import type { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync } from "fs";
import { join } from "path";
import Log from "../Log";
import { MemoryRepository } from "./memoryRepository";
import { CalendarRepository, KvRepository, TaskRepository } from "./simpleRepositories";
import { transaction } from "./util";

export interface JsonMigrationReport {
    skipped: boolean;
    backupDir: string | null;
    memories: number;
    tasks: number;
    events: number;
    errors: string[];
}

const FILES = ["memory.json", "tasks.json", "calendar.json"] as const;

/**
 * Reads `{ [key]: [...] }`. A file that can't be parsed (or has the wrong shape) is
 * moved aside to `<path>.corrupt-<ts>` — like the old JSON store did — and reported
 * as `{ corrupt: true }` so it is not retried. `null` means "leave it for next start".
 */
function readArray(path: string, key: string, errors: string[], now: number): any[] | { corrupt: true } | null {
    let raw: string;
    try {
        raw = readFileSync(path, "utf-8");
    } catch (err: any) {
        errors.push(`${path}: ${err.message}`);
        return null;
    }
    try {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed[key])) return parsed[key];
        throw new Error(`missing "${key}" array`);
    } catch (err: any) {
        errors.push(`${path}: ${err.message}`);
        try {
            renameSync(path, `${path}.corrupt-${now}`);
            return { corrupt: true };
        } catch (renameErr: any) {
            errors.push(`${path}: could not move aside: ${renameErr.message}`);
            return null;
        }
    }
}

const num = (v: unknown, fallback: number): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

/**
 * Imports the legacy `memory.json`, `tasks.json` and `calendar.json` from `dir`.
 * Idempotent: a per-file marker in `kv` plus id checks make re-runs no-ops. The
 * JSON files are copied to `<dir>/backups/json-migration-<timestamp>/` first and
 * never modified or deleted. Unreadable files are reported and left for a later retry.
 */
export function migrateJsonStores(db: DatabaseSync, dir: string, now: number = Date.now()): JsonMigrationReport {
    const kv = new KvRepository(db);
    const report: JsonMigrationReport = { skipped: true, backupDir: null, memories: 0, tasks: 0, events: 0, errors: [] };
    const pending = FILES.filter(f => existsSync(join(dir, f)) && kv.get(`json_migrated:${f}`) === undefined);
    if (pending.length === 0) return report;
    report.skipped = false;

    const backupDir = join(dir, "backups", `json-migration-${now}`);
    mkdirSync(backupDir, { recursive: true });
    for (const f of pending) copyFileSync(join(dir, f), join(backupDir, f));
    report.backupDir = backupDir;

    const memories = new MemoryRepository(db);
    const tasks = new TaskRepository(db);
    const calendar = new CalendarRepository(db);

    for (const file of pending) {
        const errors: string[] = [];
        let imported = 0;
        try {
            transaction(db, () => {
                if (file === "memory.json") {
                    const entries = readArray(join(dir, file), "entries", errors, now);
                    if (!entries) return;
                    if (!Array.isArray(entries)) { kv.set(`json_migrated:${file}`, { at: now, imported: 0, corrupt: true }); return; }
                    for (const e of entries) {
                        if (!e || typeof e.content !== "string" || !e.content) continue;
                        if (typeof e.id === "string" && memories.get(e.id)) continue;
                        const createdAt = num(e.createdAt, now);
                        memories.insert({
                            id: typeof e.id === "string" ? e.id : undefined,
                            content: e.content,
                            type: e.type === "note" ? "note" : "fact",
                            source: typeof e.source === "string" ? e.source : null,
                            untrusted: e.untrusted === true,
                            createdAt,
                            embedding: Array.isArray(e.embedding) && e.embedding.length > 0 ? e.embedding : null,
                            embeddingModel: "legacy-json",
                        });
                        imported++;
                    }
                    report.memories = imported;
                } else if (file === "tasks.json") {
                    const list = readArray(join(dir, file), "tasks", errors, now);
                    if (!list) return;
                    if (!Array.isArray(list)) { kv.set(`json_migrated:${file}`, { at: now, imported: 0, corrupt: true }); return; }
                    for (const t of list) {
                        if (!t || typeof t.instructions !== "string") continue;
                        if (typeof t.id === "string" && tasks.get(t.id)) continue;
                        tasks.insert({
                            id: typeof t.id === "string" ? t.id : undefined,
                            instructions: t.instructions,
                            dueAt: num(t.dueAt, now),
                            recurringEveryMs: typeof t.recurringEveryMs === "number" ? t.recurringEveryMs : null,
                            createdAt: num(t.createdAt, now),
                            lastRunAt: typeof t.lastRunAt === "number" ? t.lastRunAt : null,
                            ...(t.origin === "user" || t.origin === "external" ? { origin: t.origin, originSources: Array.isArray(t.originSources) ? t.originSources.map(String) : [] } : {}),
                        });
                        imported++;
                    }
                    report.tasks = imported;
                } else {
                    const list = readArray(join(dir, file), "events", errors, now);
                    if (!list) return;
                    if (!Array.isArray(list)) { kv.set(`json_migrated:${file}`, { at: now, imported: 0, corrupt: true }); return; }
                    for (const e of list) {
                        if (!e || typeof e.title !== "string") continue;
                        calendar.insert({
                            id: typeof e.id === "string" ? e.id : undefined,
                            title: e.title,
                            description: typeof e.description === "string" ? e.description : null,
                            location: typeof e.location === "string" ? e.location : null,
                            startAt: num(e.startAt, now),
                            endAt: typeof e.endAt === "number" ? e.endAt : null,
                            createdAt: num(e.createdAt, now),
                        });
                        imported++;
                    }
                    report.events = imported;
                }
                kv.set(`json_migrated:${file}`, { at: now, imported });
            });
        } catch (err: any) {
            errors.push(`${file}: ${err.message}`);
            if (file === "memory.json") report.memories = 0;
            if (file === "tasks.json") report.tasks = 0;
            if (file === "calendar.json") report.events = 0;
        }
        report.errors.push(...errors);
    }

    Log.info("Migrated legacy JSON stores into SQLite", {
        memories: report.memories, tasks: report.tasks, events: report.events, backup: backupDir, errors: report.errors.length ? report.errors : undefined,
    });
    return report;
}

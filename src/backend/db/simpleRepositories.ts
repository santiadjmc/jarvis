import type { DatabaseSync } from "node:sqlite";
import { v4 as uuid } from "uuid";
import { parseJson, type Row } from "./util";

export type TaskStatus = "pending" | "failed";
export type TaskModelRole = "fast" | "deep";

export interface TaskRecord {
    id: string;
    instructions: string;
    dueAt: number;
    recurringEveryMs: number | null;
    createdAt: number;
    lastRunAt: number | null;
    origin?: "user" | "external";
    originSources?: string[];
    owner: string | null;
    status: TaskStatus;
    attempts: number;
    lastError: string | null;
    modelRole: TaskModelRole | null;
    extraInstruction: string | null;
}

export type NewTask = Pick<TaskRecord, "instructions" | "dueAt" | "recurringEveryMs"> & Partial<Omit<TaskRecord, "instructions" | "dueAt" | "recurringEveryMs">>;

export class TaskRepository {
    constructor(private db: DatabaseSync) {}

    private map(r: Row): TaskRecord {
        return {
            id: r.id, instructions: r.instructions, dueAt: r.due_at, recurringEveryMs: r.recurring_every_ms ?? null,
            createdAt: r.created_at, lastRunAt: r.last_run_at ?? null,
            ...(r.origin ? { origin: r.origin as "user" | "external", originSources: parseJson<string[]>(r.origin_sources, []) } : {}),
            owner: r.owner ?? null,
            status: r.status === "failed" ? "failed" : "pending",
            attempts: r.attempts ?? 0,
            lastError: r.last_error ?? null,
            modelRole: r.model_role === "deep" || r.model_role === "fast" ? r.model_role : null,
            extraInstruction: r.extra_instruction ?? null,
        };
    }

    insert(t: NewTask): TaskRecord {
        const id = t.id ?? uuid();
        this.db.prepare(`INSERT INTO scheduled_tasks (id, instructions, due_at, recurring_every_ms, created_at, last_run_at, origin, origin_sources, owner, model_role, extra_instruction) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, t.instructions, t.dueAt, t.recurringEveryMs, t.createdAt ?? Date.now(), t.lastRunAt ?? null, t.origin ?? null, t.origin ? JSON.stringify(t.originSources ?? []) : null, t.owner ?? null, t.modelRole ?? null, t.extraInstruction ?? null);
        return this.get(id)!;
    }
    get(id: string): TaskRecord | null {
        const r = this.db.prepare("SELECT * FROM scheduled_tasks WHERE id = ?").get(id) as Row | undefined;
        return r ? this.map(r) : null;
    }
    list(): TaskRecord[] {
        return (this.db.prepare("SELECT * FROM scheduled_tasks ORDER BY due_at ASC").all() as Row[]).map(r => this.map(r));
    }
    listDue(now: number): TaskRecord[] {
        return (this.db.prepare("SELECT * FROM scheduled_tasks WHERE status = 'pending' AND due_at <= ? ORDER BY due_at ASC").all(now) as Row[]).map(r => this.map(r));
    }
    count(): number {
        return (this.db.prepare("SELECT COUNT(*) AS n FROM scheduled_tasks").get() as Row).n;
    }
    remove(id: string): boolean {
        return this.db.prepare("DELETE FROM scheduled_tasks WHERE id = ?").run(id).changes > 0;
    }
    reschedule(id: string, lastRunAt: number, dueAt: number): void {
        this.db.prepare("UPDATE scheduled_tasks SET last_run_at = ?, due_at = ?, status = 'pending', attempts = 0, last_error = NULL WHERE id = ?").run(lastRunAt, dueAt, id);
    }
    recordRetry(id: string, attempts: number, error: string, dueAt: number): void {
        this.db.prepare("UPDATE scheduled_tasks SET attempts = ?, last_error = ?, due_at = ? WHERE id = ?").run(attempts, error, dueAt, id);
    }
    recordFailure(id: string, attempts: number, error: string, at: number, nextDueAt: number | null): void {
        if (nextDueAt === null) {
            this.db.prepare("UPDATE scheduled_tasks SET status = 'failed', attempts = ?, last_error = ?, last_run_at = ? WHERE id = ?").run(attempts, error, at, id);
        } else {
            this.db.prepare("UPDATE scheduled_tasks SET status = 'pending', attempts = 0, last_error = ?, last_run_at = ?, due_at = ? WHERE id = ?").run(error, at, nextDueAt, id);
        }
    }
    deleteAll(): number {
        return Number(this.db.prepare("DELETE FROM scheduled_tasks").run().changes);
    }
}

export interface ProactiveMessageRecord {
    id: string;
    owner: string;
    taskId: string | null;
    title: string;
    firedAt: number;
    status: "ok" | "failed";
    content: string;
    createdAt: number;
    readAt: number | null;
}

export class ProactiveMessageRepository {
    constructor(private db: DatabaseSync) {}

    private map(r: Row): ProactiveMessageRecord {
        return {
            id: r.id, owner: r.owner, taskId: r.task_id ?? null, title: r.title, firedAt: r.fired_at,
            status: r.status === "failed" ? "failed" : "ok", content: r.content, createdAt: r.created_at, readAt: r.read_at ?? null,
        };
    }

    insert(m: { id?: string; owner: string; taskId: string | null; title: string; firedAt: number; status: "ok" | "failed"; content: string; createdAt?: number }): ProactiveMessageRecord {
        const id = m.id ?? uuid();
        this.db.prepare("INSERT INTO proactive_messages (id, owner, task_id, title, fired_at, status, content, created_at, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .run(id, m.owner, m.taskId, m.title, m.firedAt, m.status, m.content, m.createdAt ?? Date.now(), null);
        return this.get(id)!;
    }
    get(id: string): ProactiveMessageRecord | null {
        const r = this.db.prepare("SELECT * FROM proactive_messages WHERE id = ?").get(id) as Row | undefined;
        return r ? this.map(r) : null;
    }
    listUnread(owner: string, limit: number): ProactiveMessageRecord[] {
        return (this.db.prepare("SELECT * FROM proactive_messages WHERE owner = ? AND read_at IS NULL ORDER BY fired_at ASC, created_at ASC LIMIT ?").all(owner, limit) as Row[]).map(r => this.map(r));
    }
    markRead(owner: string, ids: string[], at: number): number {
        let changed = 0;
        const stmt = this.db.prepare("UPDATE proactive_messages SET read_at = ? WHERE id = ? AND owner = ? AND read_at IS NULL");
        for (const id of ids) changed += Number(stmt.run(at, id, owner).changes);
        return changed;
    }
    pruneOlderThan(before: number): number {
        return Number(this.db.prepare("DELETE FROM proactive_messages WHERE created_at < ?").run(before).changes);
    }
}

export interface EventRecord {
    id: string;
    title: string;
    description: string | null;
    location: string | null;
    startAt: number;
    endAt: number | null;
    createdAt: number;
}

export class CalendarRepository {
    constructor(private db: DatabaseSync) {}

    private map(r: Row): EventRecord {
        return { id: r.id, title: r.title, description: r.description ?? null, location: r.location ?? null, startAt: r.start_at, endAt: r.end_at ?? null, createdAt: r.created_at };
    }
    insert(e: Omit<EventRecord, "id" | "createdAt"> & { id?: string; createdAt?: number }): EventRecord {
        const id = e.id ?? uuid();
        this.db.prepare("INSERT INTO calendar_events (id, title, description, location, start_at, end_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
            .run(id, e.title, e.description, e.location, e.startAt, e.endAt, e.createdAt ?? Date.now());
        return this.map(this.db.prepare("SELECT * FROM calendar_events WHERE id = ?").get(id) as Row);
    }
    range(fromMs: number, toMs: number): EventRecord[] {
        return (this.db.prepare("SELECT * FROM calendar_events WHERE start_at >= ? AND start_at <= ? ORDER BY start_at ASC").all(fromMs, toMs) as Row[]).map(r => this.map(r));
    }
    list(): EventRecord[] {
        return (this.db.prepare("SELECT * FROM calendar_events ORDER BY start_at ASC").all() as Row[]).map(r => this.map(r));
    }
    count(): number {
        return (this.db.prepare("SELECT COUNT(*) AS n FROM calendar_events").get() as Row).n;
    }
    /** Keeps only the `max` latest events by start time. */
    trim(max: number): void {
        const over = this.count() - max;
        if (over > 0) this.db.prepare("DELETE FROM calendar_events WHERE id IN (SELECT id FROM calendar_events ORDER BY start_at ASC LIMIT ?)").run(over);
    }
    remove(id: string): boolean {
        return this.db.prepare("DELETE FROM calendar_events WHERE id = ?").run(id).changes > 0;
    }
    deleteAll(): number {
        return Number(this.db.prepare("DELETE FROM calendar_events").run().changes);
    }
}

export type SubagentStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "timeout";
export const SUBAGENT_TERMINAL: readonly SubagentStatus[] = ["succeeded", "failed", "cancelled", "timeout"];

export interface SubagentRunRecord {
    id: string;
    agent: string;
    /** The input: instructions given to the subagent. */
    task: string;
    status: SubagentStatus;
    /** The output: the subagent's final report. */
    result: string | null;
    error: string | null;
    clientId: string | null;
    conversationId: string | null;
    parentRunId: string | null;
    createdAt: number;
    startedAt: number | null;
    finishedAt: number | null;
    model: string | null;
    mode: "sync" | "background";
    depth: number;
    origin: "user" | "external";
    tainted: boolean;
    taintSources: string[];
    promptTokens: number;
    completionTokens: number;
    steps: number;
}

export interface SubagentFinish {
    result?: string | null;
    error?: string | null;
    model?: string | null;
    promptTokens?: number;
    completionTokens?: number;
    steps?: number;
    tainted?: boolean;
    taintSources?: string[];
}

export class SubagentRunRepository {
    constructor(private db: DatabaseSync) {}

    pruneFinishedBefore(before: number): number {
        return Number(this.db.prepare("DELETE FROM subagent_runs WHERE status IN ('succeeded','failed','cancelled','timeout') AND COALESCE(finished_at, created_at) < ?").run(before).changes);
    }

    private map(r: Row): SubagentRunRecord {
        let taintSources: string[] = [];
        try { taintSources = r.taint_sources ? JSON.parse(r.taint_sources) : []; } catch { /* ignore corrupt */ }
        return {
            id: r.id, agent: r.agent, task: r.task, status: r.status, result: r.result ?? null, error: r.error ?? null,
            clientId: r.client_id ?? null, conversationId: r.conversation_id ?? null, parentRunId: r.parent_run_id ?? null,
            createdAt: r.created_at, startedAt: r.started_at ?? null, finishedAt: r.finished_at ?? null,
            model: r.model ?? null, mode: r.mode === "sync" ? "sync" : "background", depth: Number(r.depth ?? 0),
            origin: r.origin === "external" ? "external" : "user", tainted: !!r.tainted, taintSources,
            promptTokens: Number(r.prompt_tokens ?? 0), completionTokens: Number(r.completion_tokens ?? 0), steps: Number(r.steps ?? 0),
        };
    }
    create(r: {
        id?: string; agent: string; task: string; clientId?: string | null; conversationId?: string | null; parentRunId?: string | null; createdAt?: number;
        model?: string | null; mode?: "sync" | "background"; depth?: number; origin?: "user" | "external";
    }): SubagentRunRecord {
        const id = r.id ?? uuid();
        this.db.prepare("INSERT INTO subagent_runs (id, agent, task, status, client_id, conversation_id, parent_run_id, created_at, model, mode, depth, origin) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)")
            .run(id, r.agent, r.task, r.clientId ?? null, r.conversationId ?? null, r.parentRunId ?? null, r.createdAt ?? Date.now(),
                r.model ?? null, r.mode ?? "background", r.depth ?? 0, r.origin ?? "user");
        return this.get(id)!;
    }
    get(id: string): SubagentRunRecord | null {
        const row = this.db.prepare("SELECT * FROM subagent_runs WHERE id = ?").get(id) as Row | undefined;
        return row ? this.map(row) : null;
    }
    markRunning(id: string, at = Date.now(), model?: string | null): void {
        this.db.prepare("UPDATE subagent_runs SET status = 'running', started_at = ?, model = COALESCE(?, model) WHERE id = ?").run(at, model ?? null, id);
    }
    /** Only moves a run that is not already terminal, so a late executor result can't overwrite a cancel/timeout. */
    finish(id: string, status: "succeeded" | "failed" | "cancelled" | "timeout", out: SubagentFinish = {}, at = Date.now()): boolean {
        const res = this.db.prepare(`UPDATE subagent_runs SET status = ?, result = ?, error = ?, finished_at = ?,
            model = COALESCE(?, model), prompt_tokens = ?, completion_tokens = ?, steps = ?, tainted = ?, taint_sources = ?
            WHERE id = ? AND status IN ('queued','running')`)
            .run(status, out.result ?? null, out.error ?? null, at, out.model ?? null, out.promptTokens ?? 0, out.completionTokens ?? 0,
                out.steps ?? 0, out.tainted ? 1 : 0, JSON.stringify(out.taintSources ?? []), id);
        return Number(res.changes) > 0;
    }
    list(opts: { status?: SubagentStatus; limit?: number; parentRunId?: string } = {}): SubagentRunRecord[] {
        const where: string[] = [];
        const args: (string | number)[] = [];
        if (opts.status) { where.push("status = ?"); args.push(opts.status); }
        if (opts.parentRunId) { where.push("parent_run_id = ?"); args.push(opts.parentRunId); }
        const rows = this.db.prepare(`SELECT * FROM subagent_runs ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT ?`)
            .all(...args, opts.limit ?? 50) as Row[];
        return rows.map(r => this.map(r));
    }
    /** Runs that were queued/running when the process died. */
    markInterrupted(at = Date.now()): number {
        return Number(this.db.prepare("UPDATE subagent_runs SET status = 'failed', error = 'interrupted by restart', finished_at = ? WHERE status IN ('queued','running')").run(at).changes);
    }
    deleteAll(): number {
        return Number(this.db.prepare("DELETE FROM subagent_runs").run().changes);
    }
}

export class KvRepository {
    constructor(private db: DatabaseSync) {}

    get<T = unknown>(key: string): T | undefined {
        const r = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as Row | undefined;
        return r ? parseJson<T | undefined>(r.value, undefined) : undefined;
    }
    set(key: string, value: unknown): void {
        this.db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
            .run(key, JSON.stringify(value), Date.now());
    }
    delete(key: string): boolean {
        return this.db.prepare("DELETE FROM kv WHERE key = ?").run(key).changes > 0;
    }
    all(): Record<string, unknown> {
        const out: Record<string, unknown> = {};
        for (const r of this.db.prepare("SELECT key, value FROM kv ORDER BY key").all() as Row[]) out[r.key] = parseJson(r.value, null);
        return out;
    }
}

import { repos } from "../../db/repositories";
import type { TaskModelRole, TaskRecord } from "../../db/simpleRepositories";
import { deriveTitle } from "../../utils/sessionTitle";

export type ScheduledTask = TaskRecord;

export interface TaskOriginMeta {
    origin: "user" | "external";
    originSources?: string[];
    owner?: string | null;
    modelRole?: TaskModelRole | null;
    extraInstruction?: string | null;
}

export interface FailureOutcome {
    final: boolean;
    attempts: number;
    nextDueAt: number | null;
}

function envInt(name: string, fallback: number, min: number): number {
    const parsed = parseInt(process.env[name] ?? "", 10);
    return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

export function proactiveMaxAttempts(): number {
    return envInt("JARVIS_PROACTIVE_MAX_ATTEMPTS", 3, 1);
}

export function proactiveTimeoutMs(): number {
    return envInt("JARVIS_PROACTIVE_TIMEOUT_MS", 120000, 1);
}

export function proactiveConcurrency(): number {
    return envInt("JARVIS_PROACTIVE_CONCURRENCY", 2, 1);
}

export function proactiveBackoffMs(attempt: number): number {
    const steps = (process.env.JARVIS_PROACTIVE_BACKOFF_MS ?? "")
        .split(",")
        .map(v => parseInt(v.trim(), 10))
        .filter(v => Number.isFinite(v) && v >= 0);
    const list = steps.length > 0 ? steps : [60000, 300000, 900000];
    return list[Math.min(Math.max(attempt, 1), list.length) - 1];
}

export function taskTitle(task: Pick<ScheduledTask, "instructions">): string {
    return deriveTitle(task.instructions) ?? "Scheduled task";
}

const MAX_TASKS = 200;

export function listTasks(): ScheduledTask[] {
    return repos().tasks.list();
}

export function listDueTasks(now: number = Date.now()): ScheduledTask[] {
    return repos().tasks.listDue(now);
}

export function addTask(instructions: string, dueAt: number, recurringEveryMs: number | null = null, meta?: TaskOriginMeta): ScheduledTask {
    const { tasks } = repos();
    if (tasks.count() >= MAX_TASKS) {
        // Previously the new task was silently dropped while reported as created.
        throw new Error(`Too many scheduled tasks (max ${MAX_TASKS}). Cancel one before adding another.`);
    }
    return tasks.insert({
        instructions,
        dueAt,
        recurringEveryMs,
        ...(meta ? { origin: meta.origin, originSources: meta.originSources ?? [] } : {}),
        owner: meta?.owner ?? null,
        modelRole: meta?.modelRole ?? null,
        extraInstruction: meta?.extraInstruction ?? null,
    });
}

export function removeTask(id: string): boolean {
    return repos().tasks.remove(id);
}

export function getTask(id: string): ScheduledTask | null {
    return repos().tasks.get(id);
}

export function markRan(id: string, now: number = Date.now()): void {
    const { tasks } = repos();
    const task = tasks.get(id);
    if (!task) return;
    if (task.recurringEveryMs && task.recurringEveryMs > 0) {
        tasks.reschedule(id, now, now + task.recurringEveryMs);
    } else {
        tasks.remove(id);
    }
}

export function recordFailure(id: string, error: string, now: number = Date.now()): FailureOutcome | null {
    const { tasks } = repos();
    const task = tasks.get(id);
    if (!task) return null;
    const attempts = task.attempts + 1;
    if (attempts < proactiveMaxAttempts()) {
        const nextDueAt = now + proactiveBackoffMs(attempts);
        tasks.recordRetry(id, attempts, error, nextDueAt);
        return { final: false, attempts, nextDueAt };
    }
    const recurring = task.recurringEveryMs && task.recurringEveryMs > 0 ? now + task.recurringEveryMs : null;
    tasks.recordFailure(id, attempts, error, now, recurring);
    return { final: true, attempts, nextDueAt: recurring };
}

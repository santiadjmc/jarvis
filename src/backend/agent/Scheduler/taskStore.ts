import { repos } from "../../db/repositories";
import type { TaskRecord } from "../../db/simpleRepositories";

export type ScheduledTask = TaskRecord;

export interface TaskOriginMeta {
    origin: "user" | "external";
    originSources?: string[];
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
    });
}

export function removeTask(id: string): boolean {
    return repos().tasks.remove(id);
}

export function markRan(id: string): void {
    const { tasks } = repos();
    const task = tasks.get(id);
    if (!task) return;
    if (task.recurringEveryMs && task.recurringEveryMs > 0) {
        const now = Date.now();
        tasks.reschedule(id, now, now + task.recurringEveryMs);
    } else {
        tasks.remove(id);
    }
}

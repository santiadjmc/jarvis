import { addTask, listTasks, removeTask, type ScheduledTask } from "../../agent/Scheduler/taskStore";
import connectionManager from "../../server/ws/ConnectionManager";
import { guardsEnabled, logGuard, taintedTaskLimits } from "../../utils/provenance";
import type { ToolContext, ToolResult, ToolSpec } from "../types";

function serializeTask(t: ScheduledTask) {
    return {
        id: t.id,
        instructions: t.instructions,
        dueAt: new Date(t.dueAt).toISOString(),
        repeatEveryMinutes: t.recurringEveryMs ? t.recurringEveryMs / 60000 : null,
        origin: t.origin ?? "user",
        status: t.status,
        attempts: t.attempts,
        lastRunAt: t.lastRunAt ? new Date(t.lastRunAt).toISOString() : null,
        lastError: t.lastError,
        nextRunAt: t.status === "pending" ? new Date(t.dueAt).toISOString() : null,
        modelRole: t.modelRole,
        extraInstruction: t.extraInstruction,
    };
}

const scheduleTask: ToolSpec = {
    name: "schedule_task",
    description: "Schedule something for Jarvis to do or say later, proactively, without the user asking again. When it fires, Jarvis runs it autonomously and pushes the result to every connected device (phone, desktop, etc.), not just the one that scheduled it; if none is connected, the result waits in the Jarvis conversation and is delivered on the next connection. Use for reminders, time-based checks, or recurring check-ins.",
    category: "schedule",
    requiresApproval: false,
    timeoutMs: 10000,
    parameters: {
        type: "object",
        properties: {
            instructions: {
                type: "string",
                description: "What Jarvis should do or say when this fires, written as an instruction to yourself, e.g. 'Remind the user to drink water' or 'Check the weather in Berlin and warn the user if they need an umbrella'.",
            },
            in_minutes: { type: "number", description: "Fire this many minutes from now. Use this or 'at', not both." },
            at: { type: "string", description: "Absolute ISO 8601 datetime to fire at, e.g. 2026-10-06T09:00:00. Use this or 'in_minutes', not both." },
            repeat_every_minutes: { type: "number", description: "If set, repeat every N minutes after the first run (e.g. 1440 for daily)." },
            model_role: { type: "string", enum: ["fast", "deep"], description: "Optional model role for the run. Defaults to fast; use deep only for work that needs heavier reasoning." },
            extra_instruction: { type: "string", description: "Optional extra guidance appended to the system prompt for this run, e.g. a tone or format to use." },
        },
        required: ["instructions"],
    },
    async execute(params: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
        const instructions = typeof params.instructions === "string" ? params.instructions.trim() : "";
        if (!instructions) return { success: false, data: null, error: "instructions is required" };

        let dueAt: number;
        const inMinutes = Number(params.in_minutes);
        if (params.in_minutes != null && Number.isFinite(inMinutes)) {
            dueAt = Date.now() + Math.max(0, inMinutes) * 60000;
        } else if (typeof params.at === "string" && params.at.trim()) {
            const parsed = Date.parse(params.at);
            if (Number.isNaN(parsed)) return { success: false, data: null, error: `Invalid 'at' datetime: ${params.at}` };
            dueAt = parsed;
        } else {
            return { success: false, data: null, error: "Provide either in_minutes or at" };
        }

        const repeatMinutes = Number(params.repeat_every_minutes);
        const owner = connectionManager.get(ctx.clientId)?.apiKeyId ?? null;
        const modelRole = params.model_role === "deep" ? "deep" : params.model_role === "fast" ? "fast" : null;
        const extraInstruction = typeof params.extra_instruction === "string" && params.extra_instruction.trim() ? params.extra_instruction.trim().slice(0, 2000) : null;

        let repeatMs = Number.isFinite(repeatMinutes) && repeatMinutes > 0 ? repeatMinutes * 60000 : null;

        if (ctx.provenance?.tainted && guardsEnabled()) {
            // Created after the conversation read external content: the run gets a
            // restricted tool set (see runProactiveTask), and the task is capped.
            const limits = taintedTaskLimits();
            const sources = ctx.provenance.sources;
            const existing = listTasks().filter(t => t.origin === "external").length;
            if (existing >= limits.maxTasks) {
                logGuard("schedule_task rejected (external-origin task cap)", { clientId: ctx.clientId, sources, existing, max: limits.maxTasks });
                return { success: false, data: null, error: `This conversation has read external content, and ${existing} task(s) created that way already exist (max ${limits.maxTasks}). Ask the user to cancel one or to schedule it in a new conversation.` };
            }
            const clamped = repeatMs !== null && repeatMs < limits.minIntervalMs;
            if (clamped) repeatMs = limits.minIntervalMs;
            const task = addTask(instructions, dueAt, repeatMs, { origin: "external", originSources: sources, owner, modelRole, extraInstruction });
            logGuard("schedule_task created from external context", { clientId: ctx.clientId, taskId: task.id, sources, repeatMs, clamped });
            return {
                success: true,
                data: {
                    ...serializeTask(task),
                    note: `Created from a conversation that read external content: it runs with a restricted, offline tool set${clamped ? ` and repeats at most every ${limits.minIntervalMs / 60000} minutes` : ""}.`,
                },
            };
        }

        const task = addTask(instructions, dueAt, repeatMs, { origin: "user", owner, modelRole, extraInstruction });
        return { success: true, data: serializeTask(task) };
    },
};

const listScheduledTasks: ToolSpec = {
    name: "list_scheduled_tasks",
    description: "List the scheduled tasks/reminders Jarvis has set up, with their status (pending or failed), attempts, last error and next run time.",
    category: "schedule",
    requiresApproval: false,
    timeoutMs: 10000,
    parameters: {
        type: "object",
        properties: {},
    },
    async execute(_params: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
        return { success: true, data: listTasks().map(serializeTask) };
    },
};

const cancelScheduledTask: ToolSpec = {
    name: "cancel_scheduled_task",
    description: "Cancel a previously scheduled task/reminder by id (see list_scheduled_tasks for ids).",
    category: "schedule",
    requiresApproval: false,
    timeoutMs: 10000,
    parameters: {
        type: "object",
        properties: {
            id: { type: "string", description: "Task id from list_scheduled_tasks" },
        },
        required: ["id"],
    },
    async execute(params: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
        const id = typeof params.id === "string" ? params.id : "";
        if (!id) return { success: false, data: null, error: "id is required" };
        const removed = removeTask(id);
        return removed
            ? { success: true, data: { id, cancelled: true } }
            : { success: false, data: null, error: `No scheduled task with id ${id}` };
    },
};

const scheduleTools: ToolSpec[] = [scheduleTask, listScheduledTasks, cancelScheduledTask];
export default scheduleTools;

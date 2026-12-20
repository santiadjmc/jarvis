import { listAgents, getAgent } from "../../agent/Subagent/agentRegistry";
import { subagentManager, isTerminal, type RunInfo } from "../../agent/Subagent/subagentRunner";
import { guardsEnabled, logGuard } from "../../utils/provenance";
import type { ToolContext, ToolResult, ToolSpec } from "../types";

/** Largest report handed back to the calling model in one tool result (the full text stays in the database). */
const MAX_REPORT_CHARS = 20_000;
const MAX_WAIT_SECONDS = 300;
const SYNC_WAIT_SECONDS = MAX_WAIT_SECONDS;

function report(run: RunInfo, full = true) {
    const text = run.result ?? "";
    const truncated = text.length > MAX_REPORT_CHARS;
    return {
        runId: run.id,
        taskId: run.id, // alias kept for the pre-lifecycle delegate_task result shape
        agent: run.agent,
        status: run.status,
        mode: run.mode,
        model: run.model,
        depth: run.depth,
        origin: run.origin,
        ...(full && isTerminal(run.status) ? { output: truncated ? text.slice(0, MAX_REPORT_CHARS) : text, truncated } : {}),
        error: run.error,
        steps: run.steps,
        usage: { promptTokens: run.promptTokens, completionTokens: run.completionTokens },
        durationMs: run.durationMs,
        // True when the subagent read external content; reading its output taints the caller's conversation too.
        tainted: run.tainted,
        taintSources: run.taintSources,
    };
}

function agentSummary(a: ReturnType<typeof listAgents>[number]) {
    return {
        id: a.id, name: a.name, description: a.description, model: a.model ?? (a.role ? `role:${a.role}` : "role:subagent"),
        fallbackModel: a.fallbackModel ?? null, maxSteps: a.maxSteps ?? null, timeoutMs: a.timeoutMs ?? null,
        tools: a.tools ? { allow: a.tools.allow ?? null, deny: a.tools.deny ?? [] } : null, canSpawn: a.canSpawn, source: a.source,
    };
}

function bool(v: unknown): boolean | undefined {
    if (typeof v === "boolean") return v;
    if (v === "true") return true;
    if (v === "false") return false;
    return undefined;
}

const delegateTask: ToolSpec = {
    name: "delegate_task",
    get description(): string {
        const presets = listAgents().map(a => `${a.id} (${a.name}: ${a.description})`).join("; ");
        return `Hand a self-contained task to an independent subagent that runs its own tool-calling loop with no memory of this conversation (put all needed context in the instructions). Two modes: "background" (default) returns a run id immediately, you keep talking to the user, and the finished report is delivered to the user on every connected device; "sync" waits for the subagent and returns its report to you so you can use it in your answer. Prefer background for slow, multi-step, or tangential work; use sync when you need the result to continue (it waits at most 5 minutes, then hands back the run id to keep waiting with get_subagent_result), and run several background tasks in parallel for independent sub-tasks (up to the server's concurrency limit; extra ones queue). Check on a background run with get_subagent_result/get_subagent_status, stop it with cancel_subagent. Subagents can only use tools that need no user approval. Optional agent presets (each sets model, tools, limits): ${presets || "none configured"}.`;
    },
    category: "agent",
    requiresApproval: false,
    timeoutMs: (SYNC_WAIT_SECONDS + 10) * 1000,
    parameters: {
        type: "object",
        properties: {
            instructions: {
                type: "string",
                description: "A clear, fully self-contained task description for the subagent. It cannot see this conversation, so include everything it needs to know and say what the final report should contain.",
            },
            agent: {
                type: "string",
                description: "Optional id of an agent preset (see list_agents). Omit to use the default subagent model with all approval-free tools.",
            },
            mode: {
                type: "string",
                enum: ["background", "sync"],
                description: "background (default): return a run id now, report goes to the user when done. sync: wait and return the report to you.",
            },
            timeout_seconds: {
                type: "number",
                description: "Optional wall-clock limit for this run in seconds (1-3600). Default comes from the agent or the server (10 minutes).",
            },
        },
        required: ["instructions"],
    },
    async execute(params: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
        const instructions = typeof params.instructions === "string" ? params.instructions.trim() : "";
        if (!instructions) return { success: false, data: null, error: "instructions is required" };
        const mode = params.mode === "sync" ? "sync" : "background";
        if (params.mode !== undefined && params.mode !== "sync" && params.mode !== "background") {
            return { success: false, data: null, error: 'mode must be "background" or "sync"' };
        }
        let agentId: string | undefined;
        if (typeof params.agent === "string" && params.agent.trim()) {
            const agent = getAgent(params.agent.trim());
            if (!agent) return { success: false, data: null, error: `Unknown agent: ${params.agent}. Use list_agents to see available agents.` };
            agentId = agent.id;
        }
        let timeoutMs: number | undefined;
        if (params.timeout_seconds !== undefined) {
            const s = Number(params.timeout_seconds);
            if (!Number.isFinite(s) || s < 1 || s > 3600) return { success: false, data: null, error: "timeout_seconds must be between 1 and 3600" };
            timeoutMs = Math.round(s * 1000);
        }

        const external = !!ctx.provenance?.tainted && guardsEnabled();
        const originSources = external ? ctx.provenance!.sources : [];
        const submitted = subagentManager.submit({
            instructions, agentId, mode, clientId: ctx.clientId, conversationId: ctx.requestId, parentRunId: ctx.subagentRunId,
            origin: external ? "external" : "user", originSources, timeoutMs,
        });
        if (!submitted.ok) {
            if (external && submitted.reason === "tainted_cap") logGuard("delegate_task rejected (subagent cap)", { clientId: ctx.clientId, sources: originSources });
            return { success: false, data: null, error: submitted.error };
        }
        const run = submitted.run;
        if (external) logGuard("delegate_task spawned from external context", { clientId: ctx.clientId, taskId: run.id, sources: originSources });

        if (mode === "background") {
            return {
                success: true,
                data: {
                    runId: run.id,
                    taskId: run.id,
                    agent: agentId ?? null,
                    status: run.status,
                    mode,
                    spawned: true,
                    origin: external ? "external" : "user",
                    note: (external
                        ? "Running in the background with a restricted, offline tool set because this conversation read external content; "
                        : "Running in the background now; ")
                        + "the result will be delivered to the user when it's done. Use get_subagent_result with this runId to check on it.",
                },
            };
        }

        const done = await subagentManager.wait(run.id, { releaseSlotOf: ctx.subagentRunId, timeoutMs: SYNC_WAIT_SECONDS * 1000 });
        if (!done) return { success: false, data: null, error: "Subagent run disappeared" };
        if (!isTerminal(done.status)) {
            return {
                success: true,
                data: {
                    runId: run.id, taskId: run.id, status: done.status, mode, stillRunning: true,
                    note: `The subagent is still running after ${SYNC_WAIT_SECONDS} seconds. Tell the user, or call get_subagent_result with this runId to keep waiting.`,
                },
            };
        }
        const data = report(done);
        return done.status === "succeeded"
            ? { success: true, data }
            : { success: false, data, error: `Subagent ${done.status}${done.error ? `: ${done.error}` : ""}` };
    },
};

const listAgentsTool: ToolSpec = {
    name: "list_agents",
    description: "List the specialized subagent presets available for delegate_task (id, what each is good at, its model, tool restrictions, limits).",
    category: "agent",
    requiresApproval: false,
    timeoutMs: 5000,
    parameters: { type: "object", properties: {} },
    async execute(): Promise<ToolResult> {
        return { success: true, data: listAgents().map(agentSummary) };
    },
};

const getSubagentResult: ToolSpec = {
    name: "get_subagent_result",
    description: "Get the status and, once finished, the final report of a subagent run started with delegate_task (use the runId it returned). Set wait_seconds to block until it finishes (up to 300s) instead of polling.",
    category: "agent",
    requiresApproval: false,
    timeoutMs: (MAX_WAIT_SECONDS + 10) * 1000,
    parameters: {
        type: "object",
        properties: {
            run_id: { type: "string", description: "Run id returned by delegate_task." },
            wait_seconds: { type: "number", description: "Optional: wait up to this many seconds (max 300) for the run to finish." },
        },
        required: ["run_id"],
    },
    async execute(params: Record<string, unknown>): Promise<ToolResult> {
        const id = typeof params.run_id === "string" ? params.run_id.trim() : "";
        if (!id) return { success: false, data: null, error: "run_id is required" };
        let run = subagentManager.get(id);
        if (!run) return { success: false, data: null, error: `No subagent run with id ${id}` };
        const wait = Number(params.wait_seconds);
        if (!isTerminal(run.status) && Number.isFinite(wait) && wait > 0) {
            run = (await subagentManager.wait(id, { timeoutMs: Math.min(wait, MAX_WAIT_SECONDS) * 1000 })) ?? run;
        }
        return { success: true, data: report(run) };
    },
};

const getSubagentStatus: ToolSpec = {
    name: "get_subagent_status",
    description: "Status of one subagent run (run_id) or, without run_id, a list of recent runs (optionally filtered by status). Does not include the full report; use get_subagent_result for that.",
    category: "agent",
    requiresApproval: false,
    timeoutMs: 5000,
    parameters: {
        type: "object",
        properties: {
            run_id: { type: "string", description: "Run id; omit to list recent runs." },
            status: { type: "string", enum: ["queued", "running", "succeeded", "failed", "cancelled", "timeout"], description: "Filter when listing." },
            limit: { type: "number", description: "Max runs when listing (default 10, max 50)." },
        },
    },
    async execute(params: Record<string, unknown>): Promise<ToolResult> {
        if (typeof params.run_id === "string" && params.run_id.trim()) {
            const run = subagentManager.get(params.run_id.trim());
            if (!run) return { success: false, data: null, error: `No subagent run with id ${params.run_id}` };
            return { success: true, data: report(run, false) };
        }
        const limit = Math.min(Math.max(Math.floor(Number(params.limit)) || 10, 1), 50);
        const status = typeof params.status === "string" ? params.status as RunInfo["status"] : undefined;
        const runs = subagentManager.list({ status, limit }).map(r => ({ ...report(r, false), task: r.task.slice(0, 200) }));
        return { success: true, data: { runs, active: subagentManager.activeCount() } };
    },
};

const cancelSubagent: ToolSpec = {
    name: "cancel_subagent",
    description: "Cancel a queued or running subagent run (and any subagents it started). Use when the task is no longer needed or is taking too long.",
    category: "agent",
    requiresApproval: false,
    timeoutMs: 5000,
    parameters: {
        type: "object",
        properties: { run_id: { type: "string", description: "Run id returned by delegate_task." } },
        required: ["run_id"],
    },
    async execute(params: Record<string, unknown>): Promise<ToolResult> {
        const id = typeof params.run_id === "string" ? params.run_id.trim() : "";
        if (!id) return { success: false, data: null, error: "run_id is required" };
        const run = subagentManager.get(id);
        if (!run) return { success: false, data: null, error: `No subagent run with id ${id}` };
        if (isTerminal(run.status)) return { success: false, data: report(run, false), error: `Run already ${run.status}` };
        subagentManager.cancel(id, "Cancelled by the assistant");
        return { success: true, data: { runId: id, cancelled: true } };
    },
};


const subagentTools: ToolSpec[] = [delegateTask, listAgentsTool, getSubagentResult, getSubagentStatus, cancelSubagent];
export default subagentTools;

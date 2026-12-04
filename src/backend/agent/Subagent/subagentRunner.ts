import Log from "../../Log";
import { repos } from "../../db";
import type { SubagentRunRecord, SubagentRunRepository, SubagentStatus } from "../../db/simpleRepositories";
import { taintedSubagentMax } from "../../utils/provenance";
import { getAgent, type ResolvedAgent } from "./agentRegistry";

/**
 * Subagent run lifecycle: queued -> running -> succeeded | failed | cancelled | timeout.
 * Runs are persisted in `subagent_runs`; this class owns scheduling (concurrency limit + queue),
 * timeouts, cancellation (cascading to child runs) and progress events. The actual model/tool loop is an
 * injected executor (ai/index.ts registers it), which keeps this module testable without an LLM.
 */

export type RunMode = "sync" | "background";
export type RunOrigin = "user" | "external";
export const TERMINAL: readonly SubagentStatus[] = ["succeeded", "failed", "cancelled", "timeout"];
export const isTerminal = (s: SubagentStatus): boolean => TERMINAL.includes(s);

export interface SubagentRequest {
    instructions: string;
    agentId?: string;
    mode?: RunMode;
    clientId?: string;
    conversationId?: string;
    /** Run id of the subagent that is delegating (nested delegation). */
    parentRunId?: string;
    /** "external" when delegated from a conversation that had ingested external content (sec M2). */
    origin?: RunOrigin;
    originSources?: string[];
    /** Overrides the agent/default timeout for this run. */
    timeoutMs?: number;
}

export type SubmitResult =
    | { ok: true; run: SubagentRunRecord }
    | { ok: false; reason: "unknown_agent" | "capacity" | "tainted_cap" | "depth" | "not_allowed"; error: string };

/** Version 1 of the subagent progress protocol (see docs/subagents.md). */
export type SubagentEventKind =
    | "queued" | "started" | "progress" | "tool_call" | "tool_result"
    | "completed" | "failed" | "cancelled" | "timeout";

export interface SubagentEvent {
    v: 1;
    event: SubagentEventKind;
    runId: string;
    parentRunId?: string;
    agent: string;
    mode: RunMode;
    depth: number;
    status: SubagentStatus;
    model?: string;
    /** progress: streamed assistant text. */
    delta?: string;
    /** tool_call / tool_result */
    tool?: string;
    success?: boolean;
    step?: number;
    error?: string;
    /** completed: the final report. */
    result?: string;
    usage?: { promptTokens: number; completionTokens: number };
    durationMs?: number;
    tainted?: boolean;
    timestamp: number;
}

export interface ExecutionContext {
    run: SubagentRunRecord;
    agent: ResolvedAgent | undefined;
    signal: AbortSignal;
    /** Taint sources when the run was delegated from a conversation that had read external content. */
    originSources: string[];
    /** Streams a progress event (progress / tool_call / tool_result) for this run. */
    emit(partial: Pick<SubagentEvent, "event"> & Partial<SubagentEvent>): void;
}

export interface ExecutionOutcome {
    output: string;
    model?: string;
    promptTokens?: number;
    completionTokens?: number;
    steps?: number;
    tainted?: boolean;
    taintSources?: string[];
}

export type Executor = (ctx: ExecutionContext) => Promise<ExecutionOutcome>;
export type EventListener = (event: SubagentEvent) => void;

export interface RunInfo extends SubagentRunRecord {
    durationMs: number | null;
}

interface Live {
    controller: AbortController;
    timer?: NodeJS.Timeout;
    agent: ResolvedAgent | undefined;
    timeoutMs: number;
    originSources: string[];
    waiters: Array<(r: SubagentRunRecord) => void>;
}

function envInt(name: string, fallback: number, min = 1): number {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n >= min ? n : fallback;
}
export const maxConcurrent = (): number => envInt("JARVIS_MAX_SUBAGENTS", 3);
export const maxQueued = (): number => envInt("JARVIS_SUBAGENT_QUEUE_MAX", 10, 0);
export const maxDepth = (): number => envInt("JARVIS_SUBAGENT_MAX_DEPTH", 2, 0);
export const defaultTimeoutMs = (): number => envInt("JARVIS_SUBAGENT_TIMEOUT_MS", 600_000);

export function toInfo(r: SubagentRunRecord): RunInfo {
    return { ...r, durationMs: r.startedAt != null && r.finishedAt != null ? r.finishedAt - r.startedAt : null };
}

export class SubagentManager {
    private executor: Executor | null = null;
    private listeners = new Set<EventListener>();
    private live = new Map<string, Live>();
    private running = new Set<string>();
    private queue: string[] = [];
    private recovered = false;

    constructor(private getRepo: () => SubagentRunRepository = () => repos().subagentRuns) {}

    private repo(): SubagentRunRepository {
        const r = this.getRepo();
        if (!this.recovered) {
            this.recovered = true;
            try {
                const n = r.markInterrupted();
                if (n > 0) Log.warn("Marked interrupted subagent runs as failed", { count: n });
            } catch (err: any) {
                Log.warn("Could not recover interrupted subagent runs", { error: err.message });
            }
        }
        return r;
    }

    setExecutor(fn: Executor | null): void {
        this.executor = fn;
    }

    onEvent(listener: EventListener): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    private emitEvent(run: SubagentRunRecord, partial: Pick<SubagentEvent, "event"> & Partial<SubagentEvent>): void {
        const ev: SubagentEvent = {
            v: 1, runId: run.id, parentRunId: run.parentRunId ?? undefined, agent: run.agent, mode: run.mode, depth: run.depth,
            status: run.status, model: run.model ?? undefined, timestamp: Date.now(), ...partial,
        };
        for (const l of this.listeners) {
            try { l(ev); } catch (err: any) { Log.warn("Subagent event listener threw", { error: err.message }); }
        }
    }

    activeCount(): { running: number; queued: number } {
        return { running: this.running.size, queued: this.queue.length };
    }

    submit(req: SubagentRequest): SubmitResult {
        const repo = this.repo();
        let agent: ResolvedAgent | undefined;
        if (req.agentId) {
            agent = getAgent(req.agentId);
            if (!agent) return { ok: false, reason: "unknown_agent", error: `Unknown agent: ${req.agentId}. Use list_agents to see available agents.` };
        }

        let depth = 0;
        if (req.parentRunId) {
            const parent = repo.get(req.parentRunId);
            if (!parent || isTerminal(parent.status)) {
                return { ok: false, reason: "not_allowed", error: "The delegating subagent run is no longer active." };
            }
            const parentAgent = getAgent(parent.agent);
            if (!parentAgent?.canSpawn) {
                return { ok: false, reason: "not_allowed", error: `Agent "${parent.agent}" is not allowed to delegate to other subagents.` };
            }
            depth = parent.depth + 1;
            if (depth > maxDepth()) {
                return { ok: false, reason: "depth", error: `Subagent nesting is limited to ${maxDepth()} level(s).` };
            }
        }

        const origin: RunOrigin = req.origin === "external" ? "external" : "user";
        if (origin === "external") {
            let external = 0;
            for (const id of this.live.keys()) if (repo.get(id)?.origin === "external") external++;
            if (external >= taintedSubagentMax()) {
                return {
                    ok: false, reason: "tainted_cap",
                    error: `Too many subagents are running; subagents started after reading external content are limited to ${taintedSubagentMax()} at a time. Wait for one to finish first.`,
                };
            }
        }
        if (this.running.size >= maxConcurrent() && this.queue.length >= maxQueued()) {
            return { ok: false, reason: "capacity", error: "Too many subagents are already running or queued; wait for one to finish first." };
        }

        const run = repo.create({
            agent: agent?.id ?? "default", task: req.instructions, clientId: req.clientId, conversationId: req.conversationId,
            parentRunId: req.parentRunId, mode: req.mode ?? "background", depth, origin,
        });
        const timeoutMs = req.timeoutMs ?? agent?.timeoutMs ?? defaultTimeoutMs();
        this.live.set(run.id, { controller: new AbortController(), agent, timeoutMs, originSources: req.originSources ?? [], waiters: [] });
        this.queue.push(run.id);
        this.emitEvent(run, { event: "queued" });
        this.pump();
        return { ok: true, run: repo.get(run.id)! };
    }

    private pump(): void {
        while (this.running.size < maxConcurrent() && this.queue.length > 0) {
            this.start(this.queue.shift()!);
        }
    }

    private start(id: string): void {
        const live = this.live.get(id);
        if (!live) return;
        const repo = this.repo();
        const exec = this.executor;
        this.running.add(id);
        repo.markRunning(id);
        const run = repo.get(id)!;
        this.emitEvent(run, { event: "started" });
        if (!exec) {
            this.finalize(id, "failed", { error: "Subagent executor not initialized yet" });
            return;
        }
        live.timer = setTimeout(() => {
            this.finalize(id, "timeout", { error: `Timed out after ${Math.round(live.timeoutMs / 1000)}s` });
        }, live.timeoutMs);
        live.timer.unref?.();

        const ctx: ExecutionContext = {
            run, agent: live.agent, signal: live.controller.signal, originSources: live.originSources,
            emit: partial => {
                if (live.controller.signal.aborted) return;
                const cur = repo.get(id);
                if (cur) this.emitEvent(cur, partial);
            },
        };
        let promise: Promise<ExecutionOutcome>;
        try { promise = exec(ctx); } catch (err) { promise = Promise.reject(err); }
        promise.then(
            out => this.finalize(id, "succeeded", {
                result: out.output, model: out.model, promptTokens: out.promptTokens, completionTokens: out.completionTokens,
                steps: out.steps, tainted: out.tainted, taintSources: out.taintSources,
            }),
            (err: any) => {
                if (live.controller.signal.aborted) return; // cancel/timeout already finalized
                Log.error("Subagent run failed", err);
                this.finalize(id, "failed", { error: err?.message || String(err) });
            },
        );
    }

    private finalize(id: string, status: "succeeded" | "failed" | "cancelled" | "timeout", out: Parameters<SubagentRunRepository["finish"]>[2]): void {
        const live = this.live.get(id);
        const repo = this.repo();
        const changed = repo.finish(id, status, out);
        if (live) {
            if (live.timer) clearTimeout(live.timer);
            this.live.delete(id);
            if (status === "cancelled" || status === "timeout") {
                live.controller.abort(new Error(status));
            }
        }
        this.running.delete(id);
        const qi = this.queue.indexOf(id);
        if (qi >= 0) this.queue.splice(qi, 1);
        const run = repo.get(id);
        if (run && changed) {
            const kind: SubagentEventKind = status === "succeeded" ? "completed" : status === "failed" ? "failed" : status;
            this.emitEvent(run, {
                event: kind, result: run.result ?? undefined, error: run.error ?? undefined,
                usage: { promptTokens: run.promptTokens, completionTokens: run.completionTokens },
                durationMs: run.startedAt != null && run.finishedAt != null ? run.finishedAt - run.startedAt : undefined, tainted: run.tainted,
            });
        }
        if (live && run) for (const w of live.waiters) w(run);
        this.pump();
    }

    /** Cancels a queued or running run and everything it spawned. Returns false if it isn't active. */
    cancel(id: string, reason = "Cancelled"): boolean {
        const repo = this.repo();
        const run = repo.get(id);
        if (!run || isTerminal(run.status)) return false;
        for (const child of repo.list({ parentRunId: id, limit: 1000 })) {
            if (!isTerminal(child.status)) this.cancel(child.id, "Cancelled with its parent");
        }
        this.finalize(id, "cancelled", { error: reason });
        return true;
    }

    cancelAll(): number {
        let n = 0;
        for (const id of Array.from(this.live.keys())) if (this.cancel(id, "Cancelled (shutdown)")) n++;
        return n;
    }

    get(id: string): RunInfo | null {
        const r = this.repo().get(id);
        return r ? toInfo(r) : null;
    }

    list(opts: { status?: SubagentStatus; limit?: number; parentRunId?: string } = {}): RunInfo[] {
        return this.repo().list(opts).map(toInfo);
    }

    /**
     * Resolves when the run is terminal (or after `timeoutMs`, with the current non-terminal record).
     * `releaseSlotOf`: a sync-delegating parent gives up its concurrency slot while it waits so children can run.
     */
    async wait(id: string, opts: { timeoutMs?: number; releaseSlotOf?: string } = {}): Promise<RunInfo | null> {
        const repo = this.repo();
        const current = repo.get(id);
        if (!current) return null;
        if (isTerminal(current.status)) return toInfo(current);
        const live = this.live.get(id);
        if (!live) return toInfo(current);

        const released = opts.releaseSlotOf && this.running.delete(opts.releaseSlotOf) ? opts.releaseSlotOf : null;
        if (released) this.pump();
        try {
            await new Promise<void>(resolve => {
                let timer: NodeJS.Timeout | undefined;
                const done = () => { if (timer) clearTimeout(timer); resolve(); };
                live.waiters.push(done);
                if (opts.timeoutMs !== undefined) {
                    timer = setTimeout(() => {
                        const i = live.waiters.indexOf(done);
                        if (i >= 0) live.waiters.splice(i, 1);
                        resolve();
                    }, opts.timeoutMs);
                }
            });
        } finally {
            if (released && this.live.has(released)) this.running.add(released);
        }
        const after = repo.get(id);
        return after ? toInfo(after) : null;
    }
}

export const subagentManager = new SubagentManager();

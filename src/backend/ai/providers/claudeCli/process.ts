import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { binaryMissing } from "./errors";
import { ProviderError } from "../types";

export interface SpawnOptions {
    binary: string;
    args: string[];
    input?: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    idleTimeoutMs?: number;
    keepStdin?: boolean;
    maxLineBytes?: number;
    maxOutputBytes?: number;
    signal?: AbortSignal;
}

export interface ExitInfo {
    code: number | null;
    signal: NodeJS.Signals | null;
    stderr: string;
    stray: string;
    timedOut: boolean;
    idleTimedOut: boolean;
    overflow?: "line" | "output";
    aborted: boolean;
    spawnError?: ProviderError;
}

export interface RunningProcess {
    events: AsyncGenerator<unknown>;
    turn(): AsyncGenerator<unknown>;
    write(input: string): void;
    alive(): boolean;
    done: Promise<ExitInfo>;
    kill(): void;
    idle(): Promise<void>;
    hold(): () => void;
}

const active = new Set<ChildProcess>();
const KILL_GRACE_MS = 3000;
const MAX_CAPTURE = 64 * 1024;
export const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
let exitHookInstalled = false;

function signalGroup(child: ChildProcess, sig: NodeJS.Signals): void {
    if (child.pid === undefined) return;
    try {
        process.kill(-child.pid, sig);
    } catch {
        try { child.kill(sig); } catch { return; }
    }
}

function installExitHook(): void {
    if (exitHookInstalled) return;
    exitHookInstalled = true;
    process.on("exit", () => { for (const child of active) signalGroup(child, "SIGKILL"); });
}

export function activeProcessCount(): number {
    return active.size;
}

export function spawnProcess(opts: SpawnOptions): RunningProcess {
    installExitHook();
    const child = spawn(opts.binary, opts.args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    active.add(child);

    let stderr = "";
    let stray = "";
    let timedOut = false;
    let idleTimedOut = false;
    let overflow: "line" | "output" | undefined;
    let aborted = false;
    let killTimer: NodeJS.Timeout | undefined;
    let spawnError: ProviderError | undefined;
    let ended = false;
    let waiter: (() => void) | undefined;
    const queue: unknown[] = [];
    const wake = () => { const w = waiter; waiter = undefined; w?.(); };
    let idleWaiters: Array<() => void> = [];
    const releaseIdle = () => { const list = idleWaiters; idleWaiters = []; for (const r of list) r(); };

    const kill = () => {
        signalGroup(child, "SIGTERM");
        if (!killTimer) {
            killTimer = setTimeout(() => signalGroup(child, "SIGKILL"), KILL_GRACE_MS);
            killTimer.unref();
        }
    };

    const timer = setTimeout(() => { timedOut = true; kill(); }, opts.timeoutMs);
    const idleLimit = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const maxLine = opts.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    const maxOutput = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    let idleTimer: NodeJS.Timeout | undefined;
    let holds = 0;
    const armIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = undefined;
        if (idleLimit <= 0 || holds > 0 || ended) return;
        idleTimer = setTimeout(() => { idleTimedOut = true; kill(); }, idleLimit);
        idleTimer.unref();
    };
    const hold = () => {
        holds++;
        armIdle();
        let released = false;
        return () => {
            if (released) return;
            released = true;
            holds--;
            armIdle();
        };
    };
    armIdle();
    const onAbort = () => { aborted = true; kill(); };
    if (opts.signal) {
        if (opts.signal.aborted) onAbort();
        else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", d => { if (stderr.length < MAX_CAPTURE) stderr += d; });
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let total = 0;
    let stopped = false;
    const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
            queue.push(JSON.parse(trimmed));
        } catch {
            if (stray.length < MAX_CAPTURE) stray += `${trimmed.slice(0, 2000)}\n`;
        }
    };
    const trip = (kind: "line" | "output") => {
        overflow = kind;
        stopped = true;
        pending = "";
        kill();
    };
    child.stdout!.on("data", (chunk: Buffer) => {
        if (stopped) return;
        armIdle();
        total += chunk.length;
        if (total > maxOutput) return trip("output");
        pending += decoder.write(chunk);
        let nl = pending.indexOf("\n");
        while (nl >= 0) {
            handleLine(pending.slice(0, nl));
            pending = pending.slice(nl + 1);
            nl = pending.indexOf("\n");
        }
        if (pending.length > maxLine) return trip("line");
        wake();
    });
    child.stdout!.on("end", () => {
        if (stopped) return;
        pending += decoder.end();
        if (pending) handleLine(pending);
        pending = "";
        wake();
    });

    child.stdin!.on("error", () => undefined);
    if (opts.keepStdin) child.stdin!.write(opts.input ?? "");
    else child.stdin!.end(opts.input ?? "");

    const done = new Promise<ExitInfo>(resolve => {
        let finished = false;
        const finish = (code: number | null, sig: NodeJS.Signals | null) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            if (idleTimer) clearTimeout(idleTimer);
            if (killTimer) clearTimeout(killTimer);
            opts.signal?.removeEventListener("abort", onAbort);
            active.delete(child);
            ended = true;
            wake();
            releaseIdle();
            resolve({ code, signal: sig, stderr, stray, timedOut, idleTimedOut, overflow, aborted, spawnError });
        };
        child.on("error", err => {
            const e = err as NodeJS.ErrnoException;
            spawnError = e.code === "ENOENT" ? binaryMissing(opts.binary) : new ProviderError(`Could not start the Claude CLI: ${e.message}`, "failed");
            if (child.pid === undefined) finish(null, null);
        });
        child.on("close", finish);
    });

    async function* events(): AsyncGenerator<unknown> {
        try {
            for (;;) {
                if (queue.length) { yield queue.shift(); continue; }
                if (ended) return;
                const parked = new Promise<void>(resolve => { waiter = resolve; });
                releaseIdle();
                await parked;
            }
        } finally {
            if (!ended) kill();
        }
    }

    async function* turn(): AsyncGenerator<unknown> {
        for (;;) {
            if (queue.length) {
                const ev = queue.shift();
                yield ev;
                if ((ev as { type?: unknown } | undefined)?.type === "result") return;
                continue;
            }
            if (ended) return;
            const parked = new Promise<void>(resolve => { waiter = resolve; });
            releaseIdle();
            await parked;
        }
    }

    const write = (input: string) => { child.stdin!.write(input); };
    const alive = () => !ended && !stopped;

    const idle = () => new Promise<void>(resolve => {
        if (ended || (waiter !== undefined && queue.length === 0)) resolve();
        else idleWaiters.push(resolve);
    });

    return { events: events(), turn, write, alive, done, kill, idle, hold };
}

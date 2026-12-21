import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { OllamaChatOptions } from "../../../types/ai";
import type { ProviderConfig } from "../../../config/schema";
import { getDb, dataDir } from "../../../db/connection";
import Log from "../../../Log";
import {
    ProviderError, UnsupportedOperationError,
    type ChatStreamChunk, type ConnectionTestResult, type DiscoveredModel, type ProviderAdapter,
} from "../types";
import { buildArgs, EMPTY_MCP_CONFIG, type SessionPlan } from "./args";
import { McpBridge } from "./bridge";
import { binaryMissing, classifyFailure } from "./errors";
import { spawnProcess } from "./process";
import { anchorOf, lastAssistantAnchor, preparePrompt, renderLatest, renderReplay, userEnvelope, type PreparedPrompt } from "./prompt";
import { SessionStore } from "./sessions";
import { normalizeStop, StreamMapper } from "./stream";

export interface ClaudeCliDeps {
    env?: NodeJS.ProcessEnv;
    db?: () => DatabaseSync;
    workDir?: string;
    bridge?: McpBridge;
    timeoutMs?: number;
    probeTtlMs?: number;
}

export const DEFAULT_BINARY = "claude";
export const DEFAULT_PROBE_MODEL = "haiku";
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_CONCURRENCY = 2;
const AUX_TIMEOUT_MS = 15000;
const PROBE_TIMEOUT_MS = 90000;
const STRIPPED_ENV = /^(JARVIS_|AI_|ANTHROPIC_|OPENAI_)|SECRET|PASSWORD/i;

const CAPABILITIES: NonNullable<DiscoveredModel["capabilities"]> = ["chat", "tools", "vision", "reasoning"];

const MODELS: DiscoveredModel[] = [
    { id: "opus", displayName: "Claude Opus (latest)", kind: "chat", contextWindow: 200000, capabilities: CAPABILITIES },
    { id: "sonnet", displayName: "Claude Sonnet (latest)", kind: "chat", contextWindow: 200000, capabilities: CAPABILITIES },
    { id: "haiku", displayName: "Claude Haiku (latest)", kind: "chat", contextWindow: 200000, capabilities: CAPABILITIES },
];

class Slots {
    private inUse = 0;
    private waiting: Array<() => void> = [];

    constructor(private limit: number) {}

    async acquire(signal?: AbortSignal): Promise<() => void> {
        if (signal?.aborted) throw abortError();
        if (this.inUse < this.limit) {
            this.inUse++;
            return () => this.release();
        }
        await new Promise<void>((resolve, reject) => {
            const grant = () => { signal?.removeEventListener("abort", onAbort); resolve(); };
            const onAbort = () => {
                this.waiting = this.waiting.filter(w => w !== grant);
                reject(abortError());
            };
            this.waiting.push(grant);
            signal?.addEventListener("abort", onAbort, { once: true });
        });
        return () => this.release();
    }

    private release(): void {
        const next = this.waiting.shift();
        if (next) next();
        else this.inUse--;
    }
}

function abortError(): Error {
    const err = new Error("aborted");
    err.name = "AbortError";
    return err;
}

interface RunState {
    started: boolean;
}

export class ClaudeCliAdapter implements ProviderAdapter {
    readonly id: string;
    readonly type = "claude-cli" as const;
    readonly supportsEmbeddings = false;
    readonly harness = true;
    private binary: string;
    private store: SessionStore;
    private bridge: McpBridge;
    private slots: Slots;
    private timeoutMs: number;
    private workDir: string;
    private probeCache?: { at: number; value: ConnectionTestResult };

    constructor(private cfg: ProviderConfig, private deps: ClaudeCliDeps = {}) {
        this.id = cfg.id;
        this.binary = cfg.binaryPath || DEFAULT_BINARY;
        this.store = new SessionStore(deps.db ?? getDb, cfg.id);
        this.bridge = deps.bridge ?? new McpBridge();
        this.slots = new Slots(cfg.maxConcurrent ?? DEFAULT_CONCURRENCY);
        this.timeoutMs = deps.timeoutMs ?? cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        this.workDir = deps.workDir ?? join(dataDir(), "claude-cli", "workspace");
    }

    private childEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
        const out: NodeJS.ProcessEnv = {};
        for (const [k, v] of Object.entries(this.deps.env ?? process.env)) {
            if (v !== undefined && !STRIPPED_ENV.test(k)) out[k] = v;
        }
        out.MCP_TOOL_TIMEOUT = String(this.timeoutMs);
        out.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
        return { ...out, ...extra };
    }

    private plan(key: string | undefined, prepared: PreparedPrompt, forceFresh: boolean): { session: SessionPlan; replay: boolean; previousTurns: number } {
        if (!key) return { session: { mode: "ephemeral" }, replay: prepared.history.length > 0, previousTurns: 0 };
        const record = forceFresh ? undefined : this.store.get(key);
        if (record && prepared.history.length > 0 && lastAssistantAnchor(prepared.history) === record.anchor) {
            return { session: { mode: "resume", sessionId: record.sessionId }, replay: false, previousTurns: record.turns };
        }
        return { session: { mode: "new", sessionId: randomUUID() }, replay: prepared.history.length > 0, previousTurns: 0 };
    }

    dropSession(conversationId: string): void {
        try { this.store.delete(conversationId); } catch (err: any) { Log.warn("Could not drop Claude CLI session", { error: err?.message }); }
    }

    async *chatStream(options: OllamaChatOptions): AsyncGenerator<ChatStreamChunk> {
        const prepared = preparePrompt(options.messages);
        const key = options.harness?.sessionKey;
        const release = await this.slots.acquire(options.signal);
        try {
            let forceFresh = false;
            for (let attempt = 0; ; attempt++) {
                const plan = this.plan(key, prepared, forceFresh);
                const state: RunState = { started: false };
                try {
                    yield* this.runOnce(options, prepared, plan, state, key);
                    return;
                } catch (err) {
                    const lost = err instanceof ProviderError && err.kind === "session_lost";
                    if (lost && plan.session.mode === "resume" && !state.started && attempt === 0) {
                        Log.warn("Claude CLI session lost, starting a fresh one", { provider: this.id });
                        if (key) this.store.delete(key);
                        forceFresh = true;
                        continue;
                    }
                    throw err;
                }
            }
        } finally {
            release();
        }
    }

    private async *runOnce(
        options: OllamaChatOptions,
        prepared: PreparedPrompt,
        plan: { session: SessionPlan; replay: boolean; previousTurns: number },
        state: RunState,
        key: string | undefined,
    ): AsyncGenerator<ChatStreamChunk> {
        mkdirSync(this.workDir, { recursive: true, mode: 0o700 });
        const tmp = mkdtempSync(join(tmpdir(), "jarvis-claude-"));
        chmodSync(tmp, 0o700);
        const promptFile = join(tmp, "system.txt");
        writeFileSync(promptFile, prepared.system || "You are Jarvis, a helpful assistant.", { mode: 0o600 });

        const harness = options.harness;
        const tools = harness && options.tools?.length ? options.tools : [];
        const mapper = new StreamMapper();
        let segment = "";
        let proc: ReturnType<typeof spawnProcess> | undefined;
        let registration: Awaited<ReturnType<McpBridge["register"]>> | undefined;

        try {
            if (harness && tools.length) {
                registration = await this.bridge.register({
                    tools,
                    signal: options.signal,
                    runTool: async call => {
                        await proc?.idle();
                        state.started = true;
                        segment = "";
                        return harness.runTool(call);
                    },
                });
            }

            const args = buildArgs({
                model: options.model || this.cfg.defaultModel,
                systemPromptFile: promptFile,
                mcpConfig: registration?.config ?? EMPTY_MCP_CONFIG,
                builtinTools: this.cfg.allowedBuiltinTools ?? [],
                exposeBridge: !!registration,
                session: plan.session,
                extraArgs: this.cfg.extraArgs ?? [],
            });
            const latest = renderLatest(prepared.latest);
            const text = plan.replay ? `${renderReplay(prepared.history)}\n\n${latest}` : latest;
            const extraEnv: NodeJS.ProcessEnv = options.thinking ? { MAX_THINKING_TOKENS: String(Math.floor(options.thinking.budgetTokens)) } : {};

            proc = spawnProcess({
                binary: this.binary,
                args,
                input: userEnvelope(text, prepared.images),
                cwd: this.workDir,
                env: this.childEnv(extraEnv),
                timeoutMs: this.timeoutMs,
                signal: options.signal,
            });

            for await (const ev of proc.events) {
                for (const chunk of mapper.handle(ev)) {
                    if (chunk.content) {
                        segment += chunk.content;
                        state.started = true;
                    }
                    yield chunk;
                }
            }
            const exit = await proc.done;
            if (options.signal?.aborted || exit.aborted) return;
            if (exit.spawnError) throw exit.spawnError;
            if (exit.timedOut) throw new ProviderError(`The Claude CLI run timed out after ${Math.round(this.timeoutMs / 1000)}s.`, "timeout");

            const summary = mapper.summary;
            const failed = summary.isError || exit.code !== 0 || !summary.sawResult;
            if (failed) {
                const detail = [summary.errorText, exit.stray, exit.stderr].filter(Boolean).join("\n");
                throw classifyFailure(detail, summary.limit)
                    ?? new ProviderError(`Claude CLI failed${exit.code ? ` (exit ${exit.code})` : ""}: ${detail.trim().slice(0, 300) || "no output"}`, "failed");
            }

            if (key && plan.session.mode !== "ephemeral") {
                this.store.put(key, {
                    sessionId: summary.sessionId ?? plan.session.sessionId,
                    anchor: anchorOf(segment),
                    turns: plan.previousTurns + 1,
                });
            }
            yield { content: "", thinking: "", done: true, usage: mapper.finalUsage(), stopReason: normalizeStop(summary.stopReason) };
        } finally {
            proc?.kill();
            registration?.dispose();
            rmSync(tmp, { recursive: true, force: true });
        }
    }

    async chat(options: OllamaChatOptions): Promise<string> {
        let out = "";
        for await (const chunk of this.chatStream({ ...options, harness: undefined, tools: undefined })) out += chunk.content;
        return out;
    }

    async embed(): Promise<number[][]> {
        throw new UnsupportedOperationError("claude-cli providers have no embeddings; assign the embedding role to an openai or openai-compatible provider");
    }

    async listModels(): Promise<DiscoveredModel[]> {
        return MODELS.map(m => ({ ...m, capabilities: m.capabilities && [...m.capabilities] }));
    }

    private run(args: string[], timeoutMs = AUX_TIMEOUT_MS): Promise<{ stdout: string; stderr: string; code: number }> {
        return new Promise((resolve, reject) => {
            execFile(this.binary, args, { env: this.childEnv(), timeout: timeoutMs, maxBuffer: 1024 * 1024, cwd: tmpdir() }, (err, stdout, stderr) => {
                const code = (err as { code?: number | string } | null)?.code;
                if (code === "ENOENT") return reject(binaryMissing(this.binary));
                if (err && typeof code !== "number") return reject(new ProviderError(`Could not run the Claude CLI: ${err.message}`, "failed"));
                resolve({ stdout, stderr, code: typeof code === "number" ? code : 0 });
            });
        });
    }

    async inspect(): Promise<{ version: string; loggedIn: boolean; method?: string; plan?: string }> {
        const v = await this.run(["--version"]);
        const version = v.stdout.trim().split(/\s+/)[0] || "unknown";
        let loggedIn = true;
        let method: string | undefined;
        let plan: string | undefined;
        try {
            const a = await this.run(["auth", "status"]);
            const parsed = JSON.parse(a.stdout);
            loggedIn = parsed.loggedIn !== false;
            method = typeof parsed.authMethod === "string" ? parsed.authMethod : undefined;
            plan = typeof parsed.subscriptionType === "string" ? parsed.subscriptionType : undefined;
        } catch (err) {
            if (err instanceof ProviderError && err.kind === "binary_missing") throw err;
        }
        return { version, loggedIn, method, plan };
    }

    async testConnection(): Promise<ConnectionTestResult> {
        const ttl = this.deps.probeTtlMs ?? 5 * 60 * 1000;
        if (this.probeCache && Date.now() - this.probeCache.at < ttl) return this.probeCache.value;
        const started = Date.now();
        let value: ConnectionTestResult;
        try {
            const info = await this.inspect();
            const label = `claude ${info.version}`;
            if (!info.loggedIn) {
                value = { ok: false, latencyMs: Date.now() - started, error: "Claude CLI is not logged in. Run `claude auth login` as the user that runs Jarvis.", detail: `${label}, not logged in` };
            } else {
                const abort = AbortSignal.timeout(PROBE_TIMEOUT_MS);
                let reply = "";
                for await (const chunk of this.chatStream({ model: this.cfg.defaultModel || DEFAULT_PROBE_MODEL, messages: [{ role: "user", content: "Reply with the single word: pong" }], signal: abort })) reply += chunk.content;
                if (!reply.trim()) throw new ProviderError("The Claude CLI answered with an empty reply.", "failed");
                const who = [info.method, info.plan].filter(Boolean).join(", ");
                value = { ok: true, latencyMs: Date.now() - started, modelCount: MODELS.length, detail: `${label}, logged in${who ? ` (${who})` : ""}` };
            }
        } catch (err: any) {
            value = { ok: false, latencyMs: Date.now() - started, error: err?.message || String(err) };
        }
        if (value.ok) this.probeCache = { at: Date.now(), value };
        return value;
    }

    async isOllamaNative(): Promise<boolean> { return false; }
    async getLoadedModels(): Promise<string[]> { return []; }
    async warmup(): Promise<number> { return -1; }
    async warmupEmbedding(): Promise<number> { return -1; }

    async isAvailable(): Promise<boolean> {
        try {
            return (await this.inspect()).loggedIn;
        } catch {
            return false;
        }
    }

    async close(): Promise<void> {
        await this.bridge.close();
    }
}

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { HarnessOptions, OllamaChatOptions } from "../../../types/ai";
import type { ProviderConfig } from "../../../config/schema";
import { getDb, dataDir } from "../../../db/connection";
import Log from "../../../Log";
import {
    ProviderError, UnsupportedOperationError,
    type ChatStreamChunk, type ConnectionTestResult, type DiscoveredModel, type ProviderAdapter,
} from "../types";
import { buildArgs, EMPTY_MCP_CONFIG, type SessionPlan } from "./args";
import { McpBridge, mcpToolName } from "./bridge";
import { buildChildEnv } from "./env";
import { transcriptExists } from "./transcript";
import { MIN_CLAUDE_VERSION, versionAtLeast } from "./version";
import { binaryMissing, classifyFailure } from "./errors";
import { DEFAULT_IDLE_TIMEOUT_MS, spawnProcess, type RunningProcess } from "./process";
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
    idleTimeoutMs?: number;
    maxLineBytes?: number;
    maxOutputBytes?: number;
    extraEnv?: NodeJS.ProcessEnv;
}

export const DEFAULT_BINARY = "claude";
export const DEFAULT_PROBE_MODEL = "haiku";
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_CONCURRENCY = 2;
const AUX_TIMEOUT_MS = 15000;
const PROBE_TIMEOUT_MS = 90000;
const TOOL_SEARCH_MIN_TOOLS = 12;
const DEFAULT_CONTEXT_WINDOW = 200000;

const CAPABILITIES: NonNullable<DiscoveredModel["capabilities"]> = ["chat", "tools", "vision", "reasoning"];

const MODELS: DiscoveredModel[] = [
    { id: "opus", displayName: "Claude Opus (latest)", kind: "chat", contextWindow: 200000, capabilities: CAPABILITIES },
    { id: "sonnet", displayName: "Claude Sonnet (latest)", kind: "chat", contextWindow: 200000, capabilities: CAPABILITIES },
    { id: "haiku", displayName: "Claude Haiku (latest)", kind: "chat", contextWindow: 200000, capabilities: CAPABILITIES },
];

function hashTools(names: string[], toolSearch: boolean): string {
    return createHash("sha256").update([...names].sort().join("\n")).update(toolSearch ? "|search" : "|plain").digest("hex").slice(0, 16);
}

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

interface WarmTurn {
    harness?: HarnessOptions;
    state: RunState;
    resetSegment: () => void;
}

interface WarmSession {
    key: string;
    model: string;
    toolsHash: string;
    promptKey: string;
    recall: string;
    anchor: string;
    sessionId: string;
    turns: number;
    proc: RunningProcess;
    registration?: Awaited<ReturnType<McpBridge["register"]>>;
    tmp: string;
    current: WarmTurn | null;
    releaseHold: (() => void) | null;
    idleTimer?: NodeJS.Timeout;
    abort: AbortController;
}

const WARM_LIFETIME_MS = 60 * 60 * 1000;
const WARM_IDLE_MS = 5 * 60 * 1000;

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
    private versionOk = false;
    private warm?: WarmSession;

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
        return buildChildEnv(this.deps.env ?? process.env, this.cfg.passEnv, {
            MCP_TOOL_TIMEOUT: String(this.timeoutMs),
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
            ...this.deps.extraEnv,
            ...extra,
        });
    }

    private async ensureVersion(): Promise<void> {
        if (this.versionOk) return;
        const out = await this.run(["--version"]);
        const version = out.stdout.trim().split(/\s+/)[0] || "";
        if (!versionAtLeast(version)) {
            throw new ProviderError(`Claude CLI ${version || "(unknown version)"} is too old; Jarvis needs ${MIN_CLAUDE_VERSION} or newer. Update it with \`claude update\`.`, "failed");
        }
        this.versionOk = true;
    }

    private plan(key: string | undefined, prepared: PreparedPrompt, forceFresh: boolean, toolsHash: string): { session: SessionPlan; replay: boolean; previousTurns: number } {
        if (!key) return { session: { mode: "ephemeral" }, replay: prepared.history.length > 0, previousTurns: 0 };
        let record = forceFresh ? undefined : this.store.get(key);
        if (record && record.toolsHash !== toolsHash) {
            Log.info("Claude CLI tool set changed, starting a fresh session", { provider: this.id });
            this.store.delete(key);
            record = undefined;
        }
        if (record && !transcriptExists(this.childEnv().CLAUDE_CONFIG_DIR, this.workDir, record.sessionId)) {
            Log.warn("Claude CLI transcript is missing, starting a fresh session", { provider: this.id });
            this.store.delete(key);
            record = undefined;
        }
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
        const exposed = this.exposedTools(options);
        const toolsHash = hashTools(exposed.map(t => mcpToolName(t.function.name)), exposed.length >= TOOL_SEARCH_MIN_TOOLS);
        const release = await this.slots.acquire(options.signal);
        try {
            await this.ensureVersion();
            if (this.warmEligible(options, key)) {
                const warmState: RunState = { started: false };
                try {
                    yield* this.runWarm(options, prepared, toolsHash, key!, warmState);
                    return;
                } catch (err) {
                    this.disposeWarm();
                    if (options.signal?.aborted) return;
                    const final = warmState.started || (err instanceof ProviderError && (err.limitReached || err.kind === "not_logged_in" || err.kind === "binary_missing"));
                    if (final) throw err;
                    Log.warn("Warm Claude CLI session failed before answering, using a fresh process", { provider: this.id, error: (err as Error)?.message });
                }
            }
            let forceFresh = false;
            for (let attempt = 0; ; attempt++) {
                const plan = { ...this.plan(key, prepared, forceFresh, toolsHash), toolsHash };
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

    private warmEligible(options: OllamaChatOptions, key: string | undefined): boolean {
        if (!options.voice || !this.cfg.voiceWarm || !key || options.thinking) return false;
        return !(this.warm?.current && this.warm.key !== key);
    }

    private disposeWarm(entry: WarmSession | undefined = this.warm): void {
        if (!entry) return;
        if (this.warm === entry) this.warm = undefined;
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        entry.releaseHold?.();
        entry.releaseHold = null;
        entry.abort.abort();
        entry.proc.kill();
        entry.registration?.dispose();
        rmSync(entry.tmp, { recursive: true, force: true });
    }

    private async spawnWarm(
        options: OllamaChatOptions,
        prepared: PreparedPrompt,
        toolsHash: string,
        key: string,
        promptKey: string,
        model: string,
        turn: WarmTurn,
    ): Promise<WarmSession> {
        const plan = this.plan(key, prepared, false, toolsHash);
        if (plan.session.mode === "ephemeral") throw new ProviderError("A warm Claude CLI session needs a conversation", "failed");
        mkdirSync(this.workDir, { recursive: true, mode: 0o700 });
        const tmp = mkdtempSync(join(tmpdir(), "jarvis-claude-"));
        chmodSync(tmp, 0o700);
        const promptFile = join(tmp, "system.txt");
        writeFileSync(promptFile, prepared.system || "You are Jarvis, a helpful assistant.", { mode: 0o600 });
        const abort = new AbortController();
        const tools = this.exposedTools(options);
        const toolSearch = tools.length >= TOOL_SEARCH_MIN_TOOLS;
        const slot: { entry?: WarmSession } = {};
        let registration: WarmSession["registration"];
        try {
            if (options.harness && tools.length) {
                registration = await this.bridge.register({
                    tools,
                    signal: abort.signal,
                    runTool: async call => {
                        const entry = slot.entry;
                        const current = entry?.current;
                        if (!entry || !current?.harness) return { text: "No turn is waiting for this tool.", isError: true };
                        await entry.proc.idle();
                        const release = entry.proc.hold();
                        current.state.started = true;
                        current.resetSegment();
                        try {
                            return await current.harness.runTool(call);
                        } finally {
                            release();
                        }
                    },
                });
            }
            const args = buildArgs({
                model,
                systemPromptFile: promptFile,
                mcpConfig: registration?.config ?? EMPTY_MCP_CONFIG,
                exposeBridge: !!registration,
                toolSearch: !!registration && toolSearch,
                session: plan.session,
                extraArgs: this.cfg.extraArgs ?? [],
            });
            const latest = renderLatest(prepared.latest);
            const text = plan.replay ? `${renderReplay(prepared.history)}\n\n${latest}` : latest;
            const extraEnv: NodeJS.ProcessEnv = {
                MAX_THINKING_TOKENS: "0",
                CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(MODELS.find(m => m.id === model)?.contextWindow ?? DEFAULT_CONTEXT_WINDOW),
                ENABLE_TOOL_SEARCH: registration && toolSearch ? "true" : "false",
            };
            const proc = spawnProcess({
                binary: this.binary,
                args,
                input: userEnvelope(text, prepared.images),
                keepStdin: true,
                cwd: this.workDir,
                env: this.childEnv(extraEnv),
                timeoutMs: WARM_LIFETIME_MS,
                idleTimeoutMs: this.deps.idleTimeoutMs ?? this.cfg.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
                maxLineBytes: this.deps.maxLineBytes,
                maxOutputBytes: this.deps.maxOutputBytes,
            });
            const entry: WarmSession = {
                key, model, toolsHash, promptKey, recall: options.harness?.voiceContext?.recall ?? "", anchor: "",
                sessionId: plan.session.sessionId, turns: plan.previousTurns, proc, registration, tmp, current: turn, releaseHold: null, abort,
            };
            slot.entry = entry;
            this.warm = entry;
            return entry;
        } catch (err) {
            registration?.dispose();
            rmSync(tmp, { recursive: true, force: true });
            throw err;
        }
    }

    private async *runWarm(
        options: OllamaChatOptions,
        prepared: PreparedPrompt,
        toolsHash: string,
        key: string,
        state: RunState,
    ): AsyncGenerator<ChatStreamChunk> {
        const model = options.model || this.cfg.defaultModel || "";
        const context = options.harness?.voiceContext;
        const promptKey = context?.key ?? anchorOf(prepared.system);
        let segment = "";
        const turn: WarmTurn = { harness: options.harness, state, resetSegment: () => { segment = ""; } };
        let entry = this.warm;
        const reusable = !!entry && entry.key === key && entry.model === model && entry.toolsHash === toolsHash && entry.promptKey === promptKey
            && entry.proc.alive() && !entry.current && prepared.history.length > 0 && lastAssistantAnchor(prepared.history) === entry.anchor;
        if (entry && !reusable) {
            this.disposeWarm(entry);
            entry = undefined;
        }
        if (!entry) {
            entry = await this.spawnWarm(options, prepared, toolsHash, key, promptKey, model, turn);
        } else {
            if (entry.idleTimer) clearTimeout(entry.idleTimer);
            entry.releaseHold?.();
            entry.releaseHold = null;
            entry.current = turn;
            const recall = context?.recall ?? "";
            const latest = renderLatest(prepared.latest);
            const text = recall && recall !== entry.recall ? `[Context for this reply]\n${recall}\n\n${latest}` : latest;
            entry.recall = recall;
            entry.proc.write(userEnvelope(text, prepared.images));
        }
        const active = entry;
        const mapper = new StreamMapper();
        let timedOut = false;
        let completed = false;
        const kill = () => this.disposeWarm(active);
        const timer = setTimeout(() => { timedOut = true; kill(); }, this.timeoutMs);
        options.signal?.addEventListener("abort", kill, { once: true });
        try {
            for await (const ev of active.proc.turn()) {
                for (const chunk of mapper.handle(ev)) {
                    if (chunk.content) {
                        segment += chunk.content;
                        state.started = true;
                    }
                    yield chunk;
                }
            }
            if (options.signal?.aborted) return;
            if (timedOut) throw new ProviderError(`The Claude CLI run timed out after ${Math.round(this.timeoutMs / 1000)}s.`, "timeout");
            const summary = mapper.summary;
            if (!summary.sawResult) {
                const exit = active.proc.alive() ? undefined : await active.proc.done;
                if (exit?.spawnError) throw exit.spawnError;
                const detail = [summary.errorText, exit?.stray, exit?.stderr].filter(Boolean).join("\n");
                throw classifyFailure(detail, summary.limit) ?? new ProviderError(`The warm Claude CLI session ended before answering${exit?.code ? ` (exit ${exit.code})` : ""}: ${detail.trim().slice(0, 300) || "no output"}`, "failed");
            }
            if (summary.isError) {
                const detail = [summary.errorText].filter(Boolean).join("\n");
                throw classifyFailure(detail, summary.limit) ?? new ProviderError(`Claude CLI failed: ${detail.trim().slice(0, 300) || "no output"}`, "failed");
            }
            active.turns += 1;
            active.anchor = anchorOf(segment);
            active.sessionId = summary.sessionId ?? active.sessionId;
            this.store.put(key, { sessionId: active.sessionId, anchor: active.anchor, turns: active.turns, toolsHash });
            active.current = null;
            active.releaseHold = active.proc.hold();
            const idleMs = this.cfg.voiceWarmIdleMs ?? WARM_IDLE_MS;
            active.idleTimer = setTimeout(() => this.disposeWarm(active), idleMs);
            active.idleTimer.unref();
            completed = true;
            yield { content: "", thinking: "", done: true, usage: mapper.finalUsage(), stopReason: normalizeStop(summary.stopReason) };
        } finally {
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", kill);
            if (!completed) this.disposeWarm(active);
        }
    }

    private exposedTools(options: OllamaChatOptions): NonNullable<OllamaChatOptions["tools"]> {
        return options.harness && options.tools?.length ? options.tools : [];
    }

    private async *runOnce(
        options: OllamaChatOptions,
        prepared: PreparedPrompt,
        plan: { session: SessionPlan; replay: boolean; previousTurns: number; toolsHash: string },
        state: RunState,
        key: string | undefined,
    ): AsyncGenerator<ChatStreamChunk> {
        mkdirSync(this.workDir, { recursive: true, mode: 0o700 });
        const tmp = mkdtempSync(join(tmpdir(), "jarvis-claude-"));
        chmodSync(tmp, 0o700);
        const promptFile = join(tmp, "system.txt");
        writeFileSync(promptFile, prepared.system || "You are Jarvis, a helpful assistant.", { mode: 0o600 });

        const harness = options.harness;
        const tools = this.exposedTools(options);
        const toolSearch = tools.length >= TOOL_SEARCH_MIN_TOOLS;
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
                        const release = proc?.hold();
                        state.started = true;
                        segment = "";
                        try {
                            return await harness.runTool(call);
                        } finally {
                            release?.();
                        }
                    },
                });
            }

            const args = buildArgs({
                model: options.model || this.cfg.defaultModel,
                systemPromptFile: promptFile,
                mcpConfig: registration?.config ?? EMPTY_MCP_CONFIG,
                exposeBridge: !!registration,
                toolSearch: !!registration && toolSearch,
                session: plan.session,
                extraArgs: this.cfg.extraArgs ?? [],
            });
            const latest = renderLatest(prepared.latest);
            const text = plan.replay ? `${renderReplay(prepared.history)}\n\n${latest}` : latest;
            const model = options.model || this.cfg.defaultModel;
            const extraEnv: NodeJS.ProcessEnv = {
                MAX_THINKING_TOKENS: options.thinking ? String(Math.floor(options.thinking.budgetTokens)) : "0",
                CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(MODELS.find(m => m.id === model)?.contextWindow ?? DEFAULT_CONTEXT_WINDOW),
                ENABLE_TOOL_SEARCH: registration && toolSearch ? "true" : "false",
            };

            proc = spawnProcess({
                binary: this.binary,
                args,
                input: userEnvelope(text, prepared.images),
                cwd: this.workDir,
                env: this.childEnv(extraEnv),
                timeoutMs: this.timeoutMs,
                idleTimeoutMs: this.deps.idleTimeoutMs ?? this.cfg.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
                maxLineBytes: this.deps.maxLineBytes,
                maxOutputBytes: this.deps.maxOutputBytes,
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
            if (exit.idleTimedOut) throw new ProviderError(`The Claude CLI went silent for ${Math.round((this.deps.idleTimeoutMs ?? this.cfg.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS) / 1000)}s and was stopped.`, "timeout");
            if (exit.overflow) throw new ProviderError(`The Claude CLI produced more output than Jarvis accepts (${exit.overflow === "line" ? "a single line" : "total output"} limit) and was stopped.`, "failed");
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
                    toolsHash: plan.toolsHash,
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
        this.disposeWarm();
        await this.bridge.close();
    }
}

import modelManager from "./ModelManager";
import llmClient from "./LLMClient";
import Log from "../Log";

export type RouteTier = "fast" | "deep";
export type RouteSource = "message" | "session" | "tier" | "routing" | "voice";
export type RoutingMode = "heuristic" | "classifier" | "fast" | "deep";

export interface RouteResult {
    model: string;
    tier: RouteTier;
    source: RouteSource;
}

export interface RouteInput {
    content: string;
    model?: string;
    tier?: "auto" | "fast" | "deep";
    sessionOverride?: string;
    sessionKey?: string;
    voice?: boolean;
}

export class UnknownModelError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "UnknownModelError";
    }
}

const CLASSIFIER_SYSTEM_PROMPT = `You are the routing classifier for Jarvis. Based ONLY on whether answering the user query requires deep multi-step reasoning, reply with exactly YES or NO.
Deep tasks: math proofs and nontrivial computation, algorithm or complex code work, logical deduction chains, long-form analysis or synthesis.
Simple tasks: quick facts, greetings, short explanations, simple arithmetic (like 2+2 or 17x23), anything answerable briefly.
Examples:
Query: "What is the capital of France?" -> NO
Query: "Prove that sqrt(2) is irrational and show the contradiction" -> YES
Query: "Write a Python function to reverse a linked list and analyze its complexity" -> YES
Query: "Tell me a joke." -> NO
Query: "The square root of 2 is irrational, please prove it in simple steps." -> YES
Now answer only YES or NO for the query below.`;

const STRONG_PATTERNS: RegExp[] = [
    /(^|\s)(prove|proof|derive|derivation)\b/i,
    /(^|\s)(equation|formula|algebra|calculus|integral|differentiat|logarithm)\b/i,
    /[0-9](\s*[+\-*/^×÷]\s*[0-9])+/,
    /(^|\s)(refactor|debug|optimi[sz]e|architect|architecture|code review)\b/i,
    /(^|\s)(algorithm|data structure|function signature|implement a|design a)\b/i,
];

const WEAK_PATTERNS: RegExp[] = [
    /(^|\s)(calculate|compute|solve|evaluate)\b/i,
    /(^|\s)(compare|contrast|versus)\b/i,
    /(^|\s)(analy[sz]e|analysis|synthesi[sz]e)\b/i,
    /(^|\s)(plan|planning|strategy|roadmap|workflow)\b/i,
    /(^|\s)(step[- ]by[- ]step|trade-?offs|pros and cons)\b/i,
];

const LONG_REQUEST_WORDS = 30;
const CLASSIFIER_CACHE_MS = 60_000;

export function parseRoutingMode(raw: string | undefined): RoutingMode {
    switch ((raw || "").trim().toLowerCase()) {
        case "classifier": return "classifier";
        case "fast":
        case "always_fast": return "fast";
        case "deep":
        case "always_deep": return "deep";
        default: return "heuristic";
    }
}

export function heuristicIsDeep(text: string): boolean {
    if (STRONG_PATTERNS.some(p => p.test(text))) return true;
    const weak = WEAK_PATTERNS.filter(p => p.test(text)).length;
    if (weak >= 2) return true;
    return weak === 1 && text.split(" ").length >= LONG_REQUEST_WORDS;
}

class ModelRouter {
    now: () => number = Date.now;
    private classified = new Map<string, { at: number; deep: boolean }>();

    async route(input: RouteInput): Promise<RouteResult> {
        const routed = await this.routeBase(input);
        if (!input.voice || routed.tier !== "fast" || (routed.source !== "routing" && routed.source !== "tier")) return routed;
        const voiceFast = modelManager.getVoiceFast();
        if (!voiceFast || modelManager.isSameModel(voiceFast, routed.model)) return routed;
        if (modelManager.supports(routed.model, "tools") && !modelManager.supports(voiceFast, "tools")) return routed;
        Log.debug("Voice turn routed to the voice fast model", { model: voiceFast, replaced: routed.model });
        return { model: voiceFast, tier: "fast", source: "voice" };
    }

    private async routeBase(input: RouteInput): Promise<RouteResult> {
        if (input.model) {
            const checked = modelManager.validate(input.model);
            if (!checked.id) throw new UnknownModelError(checked.error ?? `Unknown model "${input.model}".`);
            return { model: checked.id, tier: this.tierOf(checked.id), source: "message" };
        }

        if (input.sessionOverride) {
            const checked = modelManager.validate(input.sessionOverride);
            if (checked.id) return { model: checked.id, tier: this.tierOf(checked.id), source: "session" };
            Log.warn("Ignoring invalid session model override", { model: input.sessionOverride, error: checked.error });
        }

        if (input.tier === "fast") return { model: modelManager.getActive(), tier: "fast", source: "tier" };
        if (input.tier === "deep") return { model: modelManager.getDeep(), tier: "deep", source: "tier" };

        const mode = parseRoutingMode(process.env.JARVIS_ROUTING);
        if (mode === "fast") return this.byTier("fast");
        if (mode === "deep") return this.byTier("deep");

        const text = input.content.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
        if (text.split(" ").length < 4) return this.byTier("fast");

        if (mode === "classifier") {
            const deep = await this.classify(text, input.sessionKey);
            if (deep !== null) return this.byTier(deep ? "deep" : "fast");
        }

        const deep = heuristicIsDeep(text);
        this.logRoute(text, deep ? "deep" : "fast", "heuristic");
        return this.byTier(deep ? "deep" : "fast");
    }

    private byTier(tier: RouteTier): RouteResult {
        return { model: tier === "deep" ? modelManager.getDeep() : modelManager.getActive(), tier, source: "routing" };
    }

    private tierOf(model: string): RouteTier {
        return modelManager.isSameModel(model, modelManager.getDeep()) ? "deep" : "fast";
    }

    private async classify(text: string, sessionKey: string | undefined): Promise<boolean | null> {
        const key = sessionKey ?? "";
        const now = this.now();
        const hit = sessionKey ? this.classified.get(key) : undefined;
        if (hit && now - hit.at < CLASSIFIER_CACHE_MS) {
            this.logRoute(text, hit.deep ? "deep" : "fast", "classifier-cache");
            return hit.deep;
        }
        const startedAt = Date.now();
        const verdict = await this.classifyWithFastModel(text);
        if (verdict === null) return null;
        if (sessionKey) {
            this.classified.set(key, { at: this.now(), deep: verdict });
            if (this.classified.size > 500) {
                for (const [k, v] of this.classified) if (this.now() - v.at >= CLASSIFIER_CACHE_MS) this.classified.delete(k);
            }
        }
        this.logRoute(text, verdict ? "deep" : "fast", "classifier", Date.now() - startedAt);
        return verdict;
    }

    private async classifyWithFastModel(content: string): Promise<boolean | null> {
        const fast = modelManager.getActive();
        try {
            const reply = await llmClient.chat({
                model: fast,
                messages: [
                    { role: "system", content: CLASSIFIER_SYSTEM_PROMPT },
                    { role: "user", content },
                ],
                options: { num_predict: 16, temperature: 0 },
                keepAlive: -1,
            });
            const normalized = reply.trim().toUpperCase();
            if (normalized.startsWith("YES")) return true;
            if (normalized.startsWith("NO")) return false;
            return null;
        } catch {
            return null;
        }
    }

    private logRoute(content: string, tier: RouteTier, source: string, classifyMs?: number): void {
        Log.debug("Model routing decision", { tier, source, classifyMs, snippet: content.slice(0, 80) });
    }
}

const modelRouter = new ModelRouter();
export default modelRouter;

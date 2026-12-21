import type { HarnessOptions, OllamaChatOptions } from "../../types/ai";
import Log from "../../Log";
import type { ProviderRegistry, ResolvedModel } from "./registry";
import { ProviderError, type ChatStreamChunk } from "./types";

function fallbackFor(registry: ProviderRegistry, r: ResolvedModel, err: unknown): ResolvedModel | undefined {
    if (!(err instanceof ProviderError) || !err.limitReached) return undefined;
    const ref = r.provider.fallbackModel;
    if (!ref) return undefined;
    try {
        const target = registry.resolve(ref);
        if (target.provider.id === r.provider.id) return undefined;
        Log.warn("Provider limit reached, using fallback model", { provider: r.provider.id, fallback: target.ref });
        return target;
    } catch {
        return undefined;
    }
}

function tracked(harness: HarnessOptions | undefined, onRun: () => void): HarnessOptions | undefined {
    if (!harness) return undefined;
    return { ...harness, runTool: call => { onRun(); return harness.runTool(call); } };
}

function refusal(err: unknown): unknown {
    if (!(err instanceof ProviderError) || !err.limitReached) return err;
    return new ProviderError(`${err.message} Tools had already run in this turn, so it was not retried on the fallback model to avoid repeating their effects.`, err.kind, err.resetAt);
}

export async function chatWithFallback(registry: ProviderRegistry, options: OllamaChatOptions): Promise<string> {
    const r = registry.resolve(options.model);
    let toolRan = false;
    try {
        return await r.adapter.chat({ ...options, model: r.model, harness: tracked(options.harness, () => { toolRan = true; }) });
    } catch (err) {
        if (toolRan) throw refusal(err);
        const f = fallbackFor(registry, r, err);
        if (!f) throw err;
        return f.adapter.chat({ ...options, model: f.model });
    }
}

export async function* streamWithFallback(registry: ProviderRegistry, options: OllamaChatOptions): AsyncGenerator<ChatStreamChunk> {
    const r = registry.resolve(options.model);
    let produced = false;
    let toolRan = false;
    const harness = tracked(options.harness, () => { toolRan = true; });
    try {
        for await (const chunk of r.adapter.chatStream({ ...options, model: r.model, harness })) {
            if (chunk.content || chunk.thinking || (chunk.toolCalls && chunk.toolCalls.length > 0)) produced = true;
            yield chunk;
        }
    } catch (err) {
        if (toolRan) throw refusal(err);
        const f = produced ? undefined : fallbackFor(registry, r, err);
        if (!f) throw err;
        yield* f.adapter.chatStream({ ...options, model: f.model, harness: f.adapter.harness ? options.harness : undefined });
    }
}

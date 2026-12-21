import type { OllamaChatOptions } from "../../types/ai";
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

export async function chatWithFallback(registry: ProviderRegistry, options: OllamaChatOptions): Promise<string> {
    const r = registry.resolve(options.model);
    try {
        return await r.adapter.chat({ ...options, model: r.model });
    } catch (err) {
        const f = fallbackFor(registry, r, err);
        if (!f) throw err;
        return f.adapter.chat({ ...options, model: f.model });
    }
}

export async function* streamWithFallback(registry: ProviderRegistry, options: OllamaChatOptions): AsyncGenerator<ChatStreamChunk> {
    const r = registry.resolve(options.model);
    let produced = false;
    try {
        for await (const chunk of r.adapter.chatStream({ ...options, model: r.model })) {
            if (chunk.content || chunk.thinking) produced = true;
            yield chunk;
        }
    } catch (err) {
        const f = produced ? undefined : fallbackFor(registry, r, err);
        if (!f) throw err;
        yield* f.adapter.chatStream({ ...options, model: f.model, harness: f.adapter.harness ? options.harness : undefined });
    }
}

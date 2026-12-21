import type {
    OllamaChatOptions,
    OllamaGenerateOptions,
    OllamaModelInfo,
    OllamaMessage,
} from "../types/ai";
import { loadConfig } from "../config/jarvisConfig";
import { UnsupportedOperationError, type ChatStreamChunk, type ProviderAdapter } from "./providers/types";
import { ProviderRegistry } from "./providers/registry";
import { chatWithFallback, streamWithFallback } from "./providers/fallback";
import type { AIProviderSetting } from "./config";

export { streamDelta, finalizeToolCalls } from "./providers/http";
export type { ChatStreamChunk } from "./providers/types";

/**
 * Facade over the provider adapters. Callers pass "<provider>/<model>" refs (or bare model
 * names, which resolve to the default provider); the registry picks the adapter.
 */
class LLMClient {
    private registry: ProviderRegistry;

    constructor() {
        this.registry = new ProviderRegistry(loadConfig().config);
    }

    /** Re-read the config file / env and rebuild adapters (e.g. after the CLI edited the config). */
    reload(): void {
        this.registry = new ProviderRegistry(loadConfig().config);
    }

    getRegistry(): ProviderRegistry {
        return this.registry;
    }

    async chat(options: OllamaChatOptions): Promise<string> {
        return chatWithFallback(this.registry, options);
    }

    chatStream(options: OllamaChatOptions): AsyncGenerator<ChatStreamChunk> {
        return streamWithFallback(this.registry, options);
    }

    isHarness(model?: string): boolean {
        try {
            return !!this.registry.resolve(model).adapter.harness;
        } catch {
            return false;
        }
    }

    dropHarnessSession(conversationId: string): void {
        for (const p of this.registry.enabledProviders()) {
            try { this.registry.getAdapter(p.id).dropSession?.(conversationId); } catch { continue; }
        }
    }

    async generate(options: OllamaGenerateOptions): Promise<string> {
        const messages: OllamaMessage[] = [];
        if (options.system) messages.push({ role: "system", content: options.system });
        messages.push({ role: "user", content: options.prompt });
        return this.chat({ model: options.model, messages, options: options.options, signal: options.signal });
    }

    private embeddingTarget() {
        const ref = this.registry.config.roles.embedding;
        if (!ref) throw new UnsupportedOperationError("No embedding role configured");
        return this.registry.resolve(ref);
    }

    async embed(texts: string[]): Promise<number[][]> {
        const r = this.embeddingTarget();
        return r.adapter.embed(texts, r.model);
    }

    async embedSingle(text: string): Promise<number[]> {
        const results = await this.embed([text]);
        return results[0];
    }

    /** Models of one provider (default provider when omitted). */
    async listModels(providerId?: string): Promise<OllamaModelInfo[]> {
        const adapter = providerId ? this.registry.getAdapter(providerId) : this.registry.defaultAdapter();
        const models = await adapter.listModels();
        return models.map(m => ({ name: m.id })) as unknown as OllamaModelInfo[];
    }

    async getLoadedModels(): Promise<string[]> {
        return this.registry.defaultAdapter().getLoadedModels();
    }

    async isModelLoaded(model?: string): Promise<boolean> {
        const r = this.registry.resolve(model);
        const loaded = await r.adapter.getLoadedModels();
        return loaded.some(m => m === r.model || m.startsWith(`${r.model}:`));
    }

    async warmup(model?: string): Promise<number> {
        const r = this.registry.resolve(model);
        return r.adapter.warmup(r.model);
    }

    async warmupEmbedding(): Promise<number> {
        try {
            const r = this.embeddingTarget();
            return r.adapter.warmupEmbedding(r.model);
        } catch {
            return -1;
        }
    }

    async isAvailable(): Promise<boolean> {
        return this.registry.defaultAdapter().isAvailable();
    }

    /** Whether the provider serving `model` (default provider when omitted) is a real Ollama server. */
    async isOllamaNative(model?: string): Promise<boolean> {
        return this.registry.resolve(model).adapter.isOllamaNative();
    }

    getProviderSetting(): AIProviderSetting {
        const flavor = this.registry.getProvider(this.registry.defaultProviderId).flavor;
        return flavor === "ollama" ? "ollama" : flavor === "generic" ? "openai" : "auto";
    }

    /** Test hook / runtime override for the default provider (openai-compatible only). */
    setProvider(provider: "ollama" | "openai"): void {
        const a = this.registry.defaultAdapter() as ProviderAdapter & { setProvider?: (p: "ollama" | "openai") => void };
        a.setProvider?.(provider);
    }

    getDefaultModel(): string {
        const fast = this.registry.config.roles.fast;
        return fast ? this.registry.resolve(fast).model : "";
    }

    getEmbeddingModel(): string {
        const ref = this.registry.config.roles.embedding;
        return ref ? this.registry.resolve(ref).model : "";
    }

    getEmbeddingId(): string {
        const ref = this.registry.config.roles.embedding;
        if (!ref) return "";
        try { return this.registry.resolve(ref).ref; } catch { return ""; }
    }

    getBaseUrl(): string {
        return this.registry.getProvider(this.registry.defaultProviderId).baseUrl || "";
    }

    getAdapter(providerId?: string): ProviderAdapter {
        return providerId ? this.registry.getAdapter(providerId) : this.registry.defaultAdapter();
    }
}

const llmClient = new LLMClient();
export default llmClient;

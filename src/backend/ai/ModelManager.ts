import llmClient from "./LLMClient";
import type { ProviderRegistry } from "./providers/registry";
import type { ProviderType } from "../config/schema";
import Log from "../Log";

interface ModelConfig {
    name: string;
    displayName: string;
    maxContext: number;
    supportsTools: boolean;
    supportsStreaming: boolean;
    isEmbedding: boolean;
}

class ModelManager {
    private models = new Map<string, ModelConfig>();
    private discovered = new Map<string, ModelConfig>();
    private activeModel!: string;
    private deepModel!: string;
    private fallbackModels: string[] = [];

    private subagentModel: string | undefined;
    private voiceFastModel: string | undefined;

    constructor() {
        this.loadFromConfig();
    }

    private get registry(): ProviderRegistry {
        return llmClient.getRegistry();
    }

    /**
     * (Re)load roles and per-model metadata from the Jarvis config. Model ids here are
     * "canonical": bare for models of the default provider (so single-provider setups look
     * exactly as before), "<provider>/<model>" for everything else. Both forms are accepted
     * as input everywhere.
     */
    loadFromConfig(): void {
        const reg = this.registry;
        const { roles, models } = reg.config;
        const previous = this.models;
        this.models = new Map(this.discovered);
        this.activeModel = roles.fast ? reg.canonicalId(roles.fast) : "";
        this.deepModel = roles.deep ? reg.canonicalId(roles.deep) : this.activeModel;
        this.subagentModel = roles.subagent ? reg.canonicalId(roles.subagent) : undefined;
        this.voiceFastModel = roles.voiceFast ? reg.canonicalId(roles.voiceFast) : undefined;
        for (const m of models) {
            const id = reg.canonicalId(m.ref);
            const existing = previous.get(id);
            const isEmbedding = m.capabilities ? m.capabilities.includes("embedding") && !m.capabilities.includes("chat") : (existing?.isEmbedding ?? false);
            this.register({
                name: id,
                displayName: m.alias || existing?.displayName || id,
                maxContext: m.contextWindow || existing?.maxContext || this.guessContext(reg.split(m.ref).providerId),
                supportsTools: m.capabilities ? m.capabilities.includes("tools") : (existing?.supportsTools ?? true),
                supportsStreaming: true,
                isEmbedding,
            });
        }
    }

    private guessContext(providerId: string): number {
        const type: ProviderType | undefined = this.registry.config.providers.find(p => p.id === providerId)?.type;
        if (type === "anthropic") return 200000;
        if (type === "openai") return 128000;
        if (type === "claude-cli") return 200000;
        return 32000;
    }

    validate(input: string): { id?: string; error?: string } {
        const trimmed = input.trim();
        if (!trimmed) return { error: "empty model name" };
        const reg = this.registry;
        const id = this.canonical(trimmed);
        const { providerId, model } = reg.split(id);
        const provider = reg.config.providers.find(p => p.id === providerId);
        if (!provider) return { error: `unknown provider "${providerId}"` };
        if (!provider.enabled) return { error: `provider "${providerId}" is disabled` };
        if (!model) return { error: "empty model name" };
        const ref = `${providerId}/${model}`;
        const inRoles = Object.values(reg.config.roles).some(r => r && this.canonical(r) === id);
        if (!this.models.has(id) && !inRoles) return { error: `model "${ref}" is not configured or discovered` };
        if (this.models.get(id)?.isEmbedding) return { error: `model "${ref}" is an embedding model and cannot chat` };
        return { id };
    }

    supports(modelName: string | undefined, capability: "tools" | "vision" | "reasoning"): boolean {
        const reg = this.registry;
        const id = this.canonical(modelName || this.activeModel);
        const entry = reg.config.models.find(m => reg.canonicalId(m.ref) === id);
        if (capability === "reasoning") return !!entry?.capabilities?.includes("reasoning");
        if (!entry?.capabilities) return true;
        return entry.capabilities.includes(capability);
    }

    registerDiscovered(providerId: string, models: Array<{ id: string; displayName?: string; contextWindow?: number; kind?: string }>): void {
        for (const m of models) {
            const id = this.registry.canonicalId(`${providerId}/${m.id}`);
            if (this.models.has(id)) continue;
            const config: ModelConfig = {
                name: id,
                displayName: m.displayName || id,
                maxContext: m.contextWindow || this.guessContext(providerId),
                supportsTools: true,
                supportsStreaming: true,
                isEmbedding: m.kind === "embedding",
            };
            this.discovered.set(id, config);
            this.register(config);
        }
    }

    /** Resolve an alias (from config models) to its canonical id; other input passes through. */
    resolveAlias(name: string): string {
        const hit = this.registry.config.models.find(m => m.alias && m.alias === name);
        return hit ? this.registry.canonicalId(hit.ref) : name;
    }

    getVoiceFast(): string | undefined {
        return this.voiceFastModel;
    }

    getSubagent(): string {
        return this.subagentModel ?? this.activeModel;
    }

    register(config: ModelConfig): void {
        this.models.set(config.name, config);
    }

    getActive(): string {
        return this.activeModel;
    }

    getDeep(): string {
        return this.deepModel;
    }

    getConfig(modelName?: string): ModelConfig | undefined {
        return this.models.get(this.canonical(modelName || this.activeModel));
    }

    list(): ModelConfig[] {
        return Array.from(this.models.values()).filter(m => !m.isEmbedding);
    }

    listAll(): ModelConfig[] {
        return Array.from(this.models.values());
    }

    setFallbacks(models: string[]): void {
        this.fallbackModels = models;
    }

    getFallback(): string | undefined {
        return this.fallbackModels.find(m => m !== this.activeModel && this.models.has(m));
    }

    isSameModel(a: string, b: string): boolean {
        return this.canonical(a) === this.canonical(b);
    }

    private canonical(name: string): string {
        return this.registry.canonicalId(this.resolveAlias(name));
    }

    getMaxContext(modelName?: string): number {
        const configured = this.getConfig(modelName)?.maxContext || 32000;
        // The backend's effective window (e.g. Ollama num_ctx) may be far smaller
        // than the model's nominal context; compaction must trigger before it truncates.
        const numCtx = parseInt(process.env.JARVIS_NUM_CTX || "", 10);
        return Number.isFinite(numCtx) && numCtx > 0 ? Math.min(configured, numCtx) : configured;
    }

    /** Register models discovered on the default provider (kept for the Ollama startup path). */
    async syncWithOllama(): Promise<void> {
        await this.syncProvider(this.registry.defaultProviderId);
    }

    /** Discover models on every enabled provider; failures are logged, never thrown. */
    async syncAll(): Promise<void> {
        for (const p of this.registry.enabledProviders()) await this.syncProvider(p.id);
    }

    async syncProvider(providerId: string): Promise<void> {
        try {
            const adapter = this.registry.getAdapter(providerId);
            const remote = await adapter.listModels();
            this.registerDiscovered(providerId, remote);
            Log.info("Model registry synced", { provider: providerId, count: remote.length });
        } catch (err: any) {
            Log.warn("Failed to sync models from provider", { provider: providerId, error: err.message });
        }
    }
}

const modelManager = new ModelManager();
export default modelManager;

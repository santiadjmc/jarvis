import { parseModelRef, type JarvisConfig, type ProviderConfig } from "../../config/schema";
import { createAdapter, type EnvLike } from "./factory";
import type { FetchLike, ProviderAdapter } from "./types";

export interface ResolvedModel {
    adapter: ProviderAdapter;
    provider: ProviderConfig;
    /** Provider-local model id, as sent on the wire. */
    model: string;
    /** Fully qualified "<providerId>/<modelId>". */
    ref: string;
}

/**
 * Holds one adapter per enabled provider and resolves "<provider>/<model>" refs.
 * Bare model names resolve to the default provider, so legacy single-endpoint setups keep working.
 */
export class ProviderRegistry {
    private adapters = new Map<string, ProviderAdapter>();

    constructor(
        public readonly config: JarvisConfig,
        private env: EnvLike = process.env,
        private fetchImpl?: FetchLike,
    ) {}

    get defaultProviderId(): string {
        return this.config.defaultProvider ?? this.config.roles.fast?.split("/")[0] ?? this.config.providers.find(p => p.enabled)?.id ?? this.config.providers[0]?.id ?? "default";
    }

    providerIds(): string[] {
        return this.config.providers.map(p => p.id);
    }

    getProvider(id: string): ProviderConfig {
        const p = this.config.providers.find(x => x.id === id);
        if (!p) throw new Error(`Unknown provider "${id}". Configured providers: ${this.providerIds().join(", ") || "(none)"}`);
        return p;
    }

    getAdapter(id: string): ProviderAdapter {
        const p = this.getProvider(id);
        if (!p.enabled) throw new Error(`Provider "${id}" is disabled in the Jarvis config`);
        let a = this.adapters.get(id);
        if (!a) {
            a = createAdapter(p, this.env, this.fetchImpl);
            this.adapters.set(id, a);
        }
        return a;
    }

    /** Split a ref (or bare name) into provider + model without touching adapters. */
    split(ref: string): { providerId: string; model: string } {
        const parsed = parseModelRef(ref, this.providerIds());
        return { providerId: parsed.providerId ?? this.defaultProviderId, model: parsed.model };
    }

    resolve(ref?: string): ResolvedModel {
        const target = ref || this.config.roles.fast;
        if (!target) throw new Error("No model is configured. Set AI_MODEL or run `jarvis models roles --fast <provider/model>`.");
        const { providerId, model } = this.split(target);
        return { adapter: this.getAdapter(providerId), provider: this.getProvider(providerId), model, ref: `${providerId}/${model}` };
    }

    /** Bare for default-provider models (legacy-compatible), "<provider>/<model>" otherwise. */
    canonicalId(ref: string): string {
        const { providerId, model } = this.split(ref);
        if (providerId === this.defaultProviderId && parseModelRef(model, this.providerIds()).providerId === undefined) return model;
        return `${providerId}/${model}`;
    }

    defaultAdapter(): ProviderAdapter {
        return this.getAdapter(this.defaultProviderId);
    }

    enabledProviders(): ProviderConfig[] {
        return this.config.providers.filter(p => p.enabled);
    }
}

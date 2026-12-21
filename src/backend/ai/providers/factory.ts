import type { ProviderConfig } from "../../config/schema";
import { AnthropicAdapter } from "./anthropic";
import { ClaudeCliAdapter } from "./claudeCli";
import { OpenAIAdapter } from "./openai";
import { OpenAICompatibleAdapter } from "./openaiCompatible";
import type { FetchLike, ProviderAdapter } from "./types";

export type EnvLike = Record<string, string | undefined>;

/** Look up the provider's secret by env-var NAME. Returns undefined when unset/blank. */
export function resolveApiKey(provider: Pick<ProviderConfig, "apiKeyEnv">, env: EnvLike = process.env): string | undefined {
    if (!provider.apiKeyEnv) return undefined;
    const v = env[provider.apiKeyEnv]?.trim();
    return v || undefined;
}

export function createAdapter(provider: ProviderConfig, env: EnvLike = process.env, fetchImpl?: FetchLike): ProviderAdapter {
    const deps = { apiKey: resolveApiKey(provider, env), fetchImpl, timeoutMs: provider.timeoutMs };
    switch (provider.type) {
        case "anthropic": return new AnthropicAdapter(provider, deps);
        case "openai": return new OpenAIAdapter(provider, deps);
        case "openai-compatible": return new OpenAICompatibleAdapter(provider, deps);
        case "claude-cli": return new ClaudeCliAdapter(provider);
    }
}

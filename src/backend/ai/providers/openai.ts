import type { OllamaChatOptions } from "../../types/ai";
import type { ProviderConfig } from "../../config/schema";
import { OpenAICompatibleAdapter, parseOpenAIModels, type AdapterDeps } from "./openaiCompatible";
import type { DiscoveredModel } from "./types";

export const OPENAI_BASE_URL = "https://api.openai.com/v1";

/** Reasoning-style models take max_completion_tokens and reject sampling parameters. */
const REASONING_RE = /^(o\d|gpt-5)/;

export function classifyOpenAIModel(id: string): DiscoveredModel["kind"] {
    if (/embedding/.test(id)) return "embedding";
    if (/(whisper|tts|dall-e|gpt-image|moderation|audio|realtime|transcribe|sora|search-preview|computer-use|instruct|davinci|babbage|codex-mini)/.test(id)) return "other";
    if (/^(gpt-|o\d|chatgpt-)/.test(id)) return "chat";
    return "other";
}

/** api.openai.com. API-key auth only; chat-capable model discovery. */
export class OpenAIAdapter extends OpenAICompatibleAdapter {
    readonly type = "openai" as const;

    constructor(cfg: Pick<ProviderConfig, "id" | "baseUrl" | "timeoutMs">, deps: AdapterDeps = {}) {
        super({ ...cfg, baseUrl: cfg.baseUrl || OPENAI_BASE_URL, flavor: "generic", nativeBaseUrl: undefined }, deps);
    }

    buildChatBody(options: OllamaChatOptions, stream: boolean): Record<string, unknown> {
        const body = super.buildChatBody(options, stream);
        if (stream) body.stream_options = { include_usage: true };
        if (REASONING_RE.test(options.model)) {
            if ("max_tokens" in body) { body.max_completion_tokens = body.max_tokens; delete body.max_tokens; }
            delete body.temperature;
            delete body.top_p;
        }
        return body;
    }

    async listModels(): Promise<DiscoveredModel[]> {
        const res = await this.req(`${this.baseUrl}/models`, undefined, "GET");
        return parseOpenAIModels(await res.json())
            .map(m => ({ ...m, kind: classifyOpenAIModel(m.id) }))
            .filter(m => m.kind !== "other")
            .sort((a, b) => a.id.localeCompare(b.id));
    }
}

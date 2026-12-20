import type { ThinkingRequest } from "../types/ai";
import modelManager from "./ModelManager";

const DEFAULT_THINKING_BUDGET = 8000;

export function thinkingBudgetTokens(): number {
    const parsed = parseInt(process.env.JARVIS_THINKING_BUDGET || "", 10);
    return Number.isFinite(parsed) && parsed >= 1024 ? parsed : DEFAULT_THINKING_BUDGET;
}

export function thinkingRequest(model: string, deepTier: boolean, flag: boolean): ThinkingRequest | undefined {
    if (!deepTier && !flag) return undefined;
    return { budgetTokens: thinkingBudgetTokens(), force: modelManager.supports(model, "reasoning") };
}

import type { ToolCategory } from "../types/agent";
import type { AutonomyLevel } from "../agent/autonomy";
import type { Provenance } from "../utils/provenance";

export interface ToolParamJsonSchema {
    type: "object";
    properties: Record<string, { type: string; description?: string; enum?: unknown[]; default?: unknown; items?: unknown; maxItems?: number; additionalProperties?: unknown }>;
    required?: string[];
}

export interface ToolResult {
    success: boolean;
    data: unknown;
    error?: string;
    executionTimeMs?: number;
}

export interface DeviceToolResult {
    success: boolean;
    data?: unknown;
    error?: string;
    executionTimeMs?: number;
}

export interface ToolContext {
    clientId: string;
    requestId: string;
    targetDeviceId?: string;
    /** Whether the calling conversation has ingested external content (sec M2). */
    provenance?: Provenance;
    /** Set when the caller is a subagent run (nested delegation). */
    subagentRunId?: string;
    autonomy?: AutonomyLevel;
    approved?: boolean;
}

export interface ToolSpec {
    name: string;
    description: string;
    category: ToolCategory;
    requiresApproval: boolean;
    alwaysAsk?: boolean;
    risk?: "R0" | "R1" | "R2" | "R3";
    timeoutMs: number;
    parameters: ToolParamJsonSchema;
    runtime?: "server" | "device";
    capability?: string;
    execute(params: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult | Omit<ToolResult, "executionTimeMs">>;
}

export interface ToolResultMessagePayload {
    type: "tool_result";
    id: string;
    requestId: string;
    tool: string;
    callId: string;
    success: boolean;
    data?: unknown;
    error?: string;
}
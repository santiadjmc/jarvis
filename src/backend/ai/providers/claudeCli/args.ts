import { BRIDGE_SERVER_NAME } from "./bridge";

export type SessionPlan =
    | { mode: "ephemeral" }
    | { mode: "new"; sessionId: string }
    | { mode: "resume"; sessionId: string };

export interface ArgsInput {
    model?: string;
    systemPromptFile: string;
    mcpConfig: string;
    builtinTools: string[];
    exposeBridge: boolean;
    session: SessionPlan;
    extraArgs: string[];
}

export function buildArgs(input: ArgsInput): string[] {
    const args = [
        "-p",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--verbose",
        "--include-partial-messages",
    ];
    if (input.model) args.push("--model", input.model);
    args.push("--system-prompt-file", input.systemPromptFile, "--system-prompt-snapshot", "off");
    args.push("--tools", input.builtinTools.join(","));
    const allowed = [...(input.exposeBridge ? [`mcp__${BRIDGE_SERVER_NAME}`] : []), ...input.builtinTools];
    if (allowed.length) args.push("--allowedTools", allowed.join(","));
    args.push("--permission-mode", "dontAsk", "--permission-prompts", "none");
    args.push("--strict-mcp-config", "--mcp-config", input.mcpConfig);
    args.push("--setting-sources", "", "--disable-slash-commands");
    if (input.session.mode === "ephemeral") args.push("--no-session-persistence");
    else if (input.session.mode === "new") args.push("--session-id", input.session.sessionId);
    else args.push("--resume", input.session.sessionId);
    return [...args, ...input.extraArgs];
}

export const EMPTY_MCP_CONFIG = JSON.stringify({ mcpServers: {} });

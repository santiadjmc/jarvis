import { BRIDGE_SERVER_NAME } from "./bridge";
import { assertExtraArgs } from "./extraArgs";

export type SessionPlan =
    | { mode: "ephemeral" }
    | { mode: "new"; sessionId: string }
    | { mode: "resume"; sessionId: string };

export interface ArgsInput {
    model?: string;
    systemPromptFile: string;
    mcpConfig: string;
    exposeBridge: boolean;
    toolSearch: boolean;
    session: SessionPlan;
    extraArgs: string[];
}

export const TOOL_SEARCH = "ToolSearch";

export const RESTRICTED_SETTINGS = JSON.stringify({
    disableAllHooks: true,
    enabledPlugins: {},
    autoMemoryEnabled: false,
    claudeMdExcludes: ["**/CLAUDE.md", "**/CLAUDE.local.md", "**/.claude/rules/**"],
});

export const DENIED_BUILTINS = [
    "Bash", "BashOutput", "KillShell", "Edit", "MultiEdit", "Write", "NotebookEdit", "Read", "Glob", "Grep", "LS",
    "WebFetch", "WebSearch", "Task", "Agent", "Workflow", "Skill", "TodoWrite", "ExitPlanMode", "AskUserQuestion",
    "ScheduleWakeup", "CronCreate", "CronDelete", "CronList", "Monitor", "EnterWorktree", "ExitWorktree",
    "TaskStop", "SendMessage", "PushNotification", "ListAgents", "DesignSync", "ReportFindings",
];

export function buildArgs(input: ArgsInput): string[] {
    assertExtraArgs(input.extraArgs);
    const args = [
        "-p",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--verbose",
        "--include-partial-messages",
    ];
    if (input.model) args.push("--model", input.model);
    args.push("--system-prompt-file", input.systemPromptFile, "--system-prompt-snapshot", "off");
    args.push("--tools", input.toolSearch ? TOOL_SEARCH : "");
    const allowed = [...(input.exposeBridge ? [`mcp__${BRIDGE_SERVER_NAME}`] : []), ...(input.toolSearch ? [TOOL_SEARCH] : [])];
    if (allowed.length) args.push("--allowedTools", allowed.join(","));
    args.push("--disallowedTools", DENIED_BUILTINS.join(","));
    args.push("--permission-mode", "dontAsk", "--permission-prompts", "none");
    args.push("--strict-mcp-config", "--mcp-config", input.mcpConfig);
    args.push("--setting-sources", "", "--settings", RESTRICTED_SETTINGS);
    args.push("--disable-slash-commands", "--no-chrome");
    if (input.session.mode === "ephemeral") args.push("--no-session-persistence");
    else if (input.session.mode === "new") args.push("--session-id", input.session.sessionId);
    else args.push("--resume", input.session.sessionId);
    return [...input.extraArgs, ...args];
}

export const EMPTY_MCP_CONFIG = JSON.stringify({ mcpServers: {} });

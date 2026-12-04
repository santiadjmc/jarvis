/** Tools that let an agent start or manage other subagents; withheld unless the agent has `canSpawn` (and depth allows). */
export const SPAWN_TOOLS: ReadonlySet<string> = new Set([
    "delegate_task", "list_agents", "get_subagent_result", "get_subagent_status", "cancel_subagent",
]);

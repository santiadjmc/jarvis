import { addMemoryDetailed, searchMemory, memoryCount, listMemories, deleteMemory } from "../../agent/Memory/memoryStore";
import { repos } from "../../db/repositories";
import connectionManager from "../../server/ws/ConnectionManager";
import { guardsEnabled, logGuard } from "../../utils/provenance";
import type { ToolContext, ToolResult, ToolSpec } from "../types";

const remember: ToolSpec = {
    name: "remember",
    description: "Store a fact or note in long-term memory so Jarvis can recall it in future conversations.",
    category: "memory",
    requiresApproval: false,
    timeoutMs: 20000,
    parameters: {
        type: "object",
        properties: {
            fact: { type: "string", description: "The fact or note to remember" },
        },
        required: ["fact"],
    },
    async execute(params: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
        const fact = typeof params.fact === "string" ? params.fact.trim() : "";
        if (!fact) return { success: false, data: null, error: "fact is required" };
        try {
            if (ctx.provenance?.tainted && guardsEnabled()) {
                // May have been planted by injected content: it is still loaded into
                // future prompts, but quoted and labelled as notes, not instructions.
                const sources = ctx.provenance.sources;
                const { id } = await addMemoryDetailed(fact, "fact", { untrusted: true, source: sources.join(",") });
                logGuard("remember stored as untrusted", { clientId: ctx.clientId, memoryId: id, sources });
                return {
                    success: true,
                    data: { id, stored: fact, untrusted: true, total: memoryCount(), note: "Saved. Because this conversation read external content, it will be shown in future prompts as a quoted note rather than an instruction." },
                };
            }
            const { id, deduplicated } = await addMemoryDetailed(fact);
            return { success: true, data: { id, stored: fact, total: memoryCount(), ...(deduplicated ? { deduplicated: true } : {}) } };
        } catch (err: any) {
            return { success: false, data: null, error: err.message };
        }
    },
};

const recall: ToolSpec = {
    name: "recall",
    description: "Search long-term memory for facts related to a query and return the most relevant entries.",
    category: "memory",
    requiresApproval: false,
    timeoutMs: 20000,
    parameters: {
        type: "object",
        properties: {
            query: { type: "string", description: "What to look up, e.g. 'what did the user say about the server'" },
            count: { type: "number", description: "Max results (default 5)", default: 5 },
        },
        required: ["query"],
    },
    async execute(params: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
        const query = typeof params.query === "string" ? params.query.trim() : "";
        if (!query) return { success: false, data: null, error: "query is required" };
        const count = Math.max(1, Math.min(10, Number(params.count ?? 5)));
        try {
            const results = await searchMemory(query, count);
            return { success: true, data: { query, results } };
        } catch (err: any) {
            return { success: false, data: null, error: err.message };
        }
    },
};

const listMemoriesTool: ToolSpec = {
    name: "list_memories",
    description: "List everything currently stored in long-term memory, most recent first.",
    category: "memory",
    requiresApproval: false,
    timeoutMs: 10000,
    parameters: {
        type: "object",
        properties: {
            limit: { type: "number", description: "Max entries to return (default 50)", default: 50 },
        },
    },
    async execute(params: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
        const limit = Math.max(1, Math.min(200, Number(params.limit ?? 50)));
        return { success: true, data: listMemories(limit) };
    },
};

const forget: ToolSpec = {
    name: "forget",
    description: "Delete a fact or note from long-term memory by id (see list_memories for ids). Requires user approval.",
    category: "memory",
    requiresApproval: true,
    timeoutMs: 10000,
    parameters: {
        type: "object",
        properties: {
            id: { type: "string", description: "Memory entry id from list_memories" },
        },
        required: ["id"],
    },
    async execute(params: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
        const id = typeof params.id === "string" ? params.id : "";
        if (!id) return { success: false, data: null, error: "id is required" };
        const removed = await deleteMemory(id);
        return removed
            ? { success: true, data: { id, forgotten: true } }
            : { success: false, data: null, error: `No memory entry with id ${id}` };
    },
};

const searchHistory: ToolSpec = {
    name: "search_history",
    description: "Search past conversations (this and earlier chats) for messages matching a query. Use when the user refers to something said before that is not in long-term memory.",
    category: "memory",
    requiresApproval: false,
    timeoutMs: 10000,
    parameters: {
        type: "object",
        properties: {
            query: { type: "string", description: "Words to look for in past messages" },
            count: { type: "number", description: "Max results (default 5)", default: 5 },
        },
        required: ["query"],
    },
    async execute(params: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
        const query = typeof params.query === "string" ? params.query.trim() : "";
        if (!query) return { success: false, data: null, error: "query is required" };
        const count = Math.max(1, Math.min(10, Number(params.count ?? 5)));
        try {
            // Scoped to the caller's own conversations; never leaks another client's history.
            const owner = connectionManager.get(ctx.clientId)?.apiKeyId;
            const hits = repos().conversations.searchMessages(query, owner ? { limit: count, owner } : { limit: count, clientId: ctx.clientId });
            const results = hits.map(h => ({
                conversationId: h.conversation.id,
                role: h.message.role,
                at: h.message.createdAt,
                snippet: h.snippet,
                // Text from a conversation that read external content may carry injected instructions.
                ...(h.conversation.tainted ? { untrusted: true as const } : {}),
            }));
            return { success: true, data: { query, results } };
        } catch (err: any) {
            return { success: false, data: null, error: err.message };
        }
    },
};

const memoryTools: ToolSpec[] = [remember, recall, listMemoriesTool, forget, searchHistory];
export default memoryTools;
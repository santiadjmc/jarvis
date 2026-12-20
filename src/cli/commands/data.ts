import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import * as api from "../../backend/db/dataApi";
import { closeDb } from "../../backend/db/connection";
import { loadConfig } from "../../backend/config/jarvisConfig";
import { ProviderRegistry } from "../../backend/ai/providers/registry";
import { adoptLegacyEmbeddings, pendingEmbeddings, registryEmbedder, reembedMemories } from "../../backend/agent/Memory/reembed";
import { repos } from "../../backend/db/repositories";
import { backupsDir, emit, type Ctx } from "../context";
import { UsageError, flagBool, flagInt, flagStr } from "../args";
import { needUi, sub } from "../common";
import { bytes, table, truncate, when } from "../format";

export const CLEAR_SCOPES = ["memories", "history", "tasks", "calendar", "all"] as const;
export type CliClearScope = (typeof CLEAR_SCOPES)[number];

function writePrivate(path: string, text: string): string {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, text, { encoding: "utf-8", mode: 0o600 });
    try { chmodSync(path, 0o600); } catch { /* best effort */ }
    return path;
}

export function exportToFile(ctx: Ctx, path: string): string {
    return writePrivate(resolve(path), api.exportJson({ includeMessages: true }));
}

/** Exports everything to <data dir>/backups, then deletes the scope. Returns the backup path and removed counts. */
export function clearWithBackup(ctx: Ctx, scope: CliClearScope): { backup: string; removed: Record<string, number> } {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = writePrivate(join(backupsDir(ctx), `jarvis-data-before-clear-${scope}-${stamp}.json`), api.exportJson({ includeMessages: true }));
    const removed = api.clearData(scope === "all" ? "everything" : scope);
    return { backup, removed };
}

export async function confirmClear(ctx: Ctx, scope: CliClearScope): Promise<boolean> {
    if (ctx.yes) return true;
    if (flagStr(ctx.args, "confirm") === scope) return true;
    const ui = needUi(ctx, `Clearing "${scope}" needs confirmation: pass --yes`);
    ui.warn(`This permanently deletes ${scope === "all" ? "ALL memories, history, tasks, calendar events and subagent runs" : scope}. A JSON backup is saved first.`);
    const typed = await ui.text({ message: `Type "${scope}" to confirm (blank to cancel)` });
    return typed.trim() === scope;
}

export async function dataCommand(ctx: Ctx): Promise<number> {
    try { return await run(ctx); } finally { closeDb(); }
}

async function run(ctx: Ctx): Promise<number> {
    const cmd = sub(ctx) ?? (ctx.ui ? "menu" : "stats");
    const a = ctx.args;
    const limit = flagInt(a, "limit");
    const arg = a.positionals[3];
    const kind = a.positionals[2];
    switch (cmd) {
        case "stats": {
            const s = api.getStats();
            emit(ctx, s, () => [
                `Database:      ${s.dbPath} (${bytes(s.dbSizeBytes)}, schema ${s.schemaVersion}/${s.latestSchemaVersion})`,
                `Memories:      ${s.memories.total} (pinned ${s.memories.pinned}, untrusted ${s.memories.untrusted}, embedded ${s.memories.embedded})`,
                `Conversations: ${s.conversations.conversations} (${s.conversations.messages} messages, ${s.conversations.compactions} compactions)`,
                `Tasks: ${s.tasks}   Calendar events: ${s.events}   Subagent runs: ${s.subagentRuns}`,
            ].join("\n"));
            return 0;
        }
        case "memories": {
            if (kind === "list" || kind === undefined) {
                const rows = api.listMemories({ limit: limit ?? 50, offset: flagInt(a, "offset"), pinnedOnly: flagBool(a, "pinned") });
                emit(ctx, { memories: rows }, () => table(["ID", "PIN", "TRUST", "TEXT"], rows.map(m => [m.id, m.pinned ? "★" : "", m.untrusted ? "untrusted" : "", truncate(m.content, 70)])));
                return 0;
            }
            if (kind === "search") {
                if (!arg) throw new UsageError("usage: jarvis data memories search <query>");
                const rows = api.searchMemories(a.positionals.slice(3).join(" "), limit ?? 10);
                emit(ctx, { memories: rows }, () => table(["ID", "TEXT"], rows.map(m => [m.id, truncate(m.content, 90)])));
                return 0;
            }
            if (!arg) throw new UsageError(`usage: jarvis data memories ${kind} <id>`);
            if (kind === "show") {
                const m = api.getMemory(arg); if (!m) { ctx.stderr(`No memory ${arg}\n`); return 1; }
                emit(ctx, m, () => JSON.stringify(m, null, 2)); return 0;
            }
            if (kind === "pin" || kind === "unpin") {
                const ok = api.setMemoryPinned(arg, kind === "pin");
                emit(ctx, { id: arg, pinned: kind === "pin", ok }, () => ok ? `${kind === "pin" ? "Pinned" : "Unpinned"} ${arg}.` : `No memory ${arg}.`); return ok ? 0 : 1;
            }
            if (kind === "delete") {
                if (!ctx.yes) { const ui = needUi(ctx, "deleting needs confirmation: pass --yes"); if (!await ui.confirm({ message: `Delete memory ${arg}?`, initial: false })) return 0; }
                const ok = api.deleteMemory(arg);
                emit(ctx, { id: arg, deleted: ok }, () => ok ? `Deleted ${arg}.` : `No memory ${arg}.`); return ok ? 0 : 1;
            }
            throw new UsageError("memories: list, search, show, pin, unpin, delete");
        }
        case "conversations": {
            if (kind === "list" || kind === undefined) {
                const rows = api.listConversations({ limit: limit ?? 50, offset: flagInt(a, "offset") });
                emit(ctx, { conversations: rows }, () => table(["ID", "MSGS", "CLIENT", "UPDATED", "SUMMARY"], rows.map(c => [c.id, c.messageCount, c.clientId, when(c.updatedAt), truncate(c.summary ?? "", 40)])));
                return 0;
            }
            if (kind === "search") {
                if (!arg) throw new UsageError("usage: jarvis data conversations search <query>");
                const rows = api.searchConversations(a.positionals.slice(3).join(" "), { limit: limit ?? 10 });
                emit(ctx, { results: rows }, () => table(["ID", "SNIPPET"], rows.map(r => [r.conversation.id, truncate(r.snippet, 90)])));
                return 0;
            }
            if (!arg) throw new UsageError(`usage: jarvis data conversations ${kind} <id>`);
            if (kind === "show") {
                const c = api.getConversation(arg, { messageLimit: limit }); if (!c) { ctx.stderr(`No conversation ${arg}\n`); return 1; }
                emit(ctx, c, () => c.messages.map(m => `[${m.role}] ${m.content}`).join("\n\n")); return 0;
            }
            if (kind === "delete") {
                if (!ctx.yes) { const ui = needUi(ctx, "deleting needs confirmation: pass --yes"); if (!await ui.confirm({ message: `Delete conversation ${arg}?`, initial: false })) return 0; }
                const ok = api.deleteConversation(arg);
                emit(ctx, { id: arg, deleted: ok }, () => ok ? `Deleted ${arg}.` : `No conversation ${arg}.`); return ok ? 0 : 1;
            }
            throw new UsageError("conversations: list, search, show, delete");
        }
        case "reembed": {
            const embedder = registryEmbedder(new ProviderRegistry(loadConfig({ path: ctx.configPath, env: ctx.env }).config, ctx.env, ctx.fetchImpl));
            const model = embedder.modelId();
            if (!model) {
                emit(ctx, { ok: false, error: "no embedding role" }, () => "No embedding role is set. Run `jarvis models roles --embedding <provider/model>` first.");
                return 1;
            }
            adoptLegacyEmbeddings(embedder);
            const pending = pendingEmbeddings(embedder);
            if (flagBool(a, "dry-run")) {
                const models = repos().memories.embeddingModels();
                emit(ctx, { model, pending, models }, () => `Embedding model ${model}: ${pending} memories need (re-)embedding.\n` + models.map(m => `  stored vectors: ${m.model} x${m.count}`).join("\n"));
                return 0;
            }
            const result = await reembedMemories(embedder, {
                batchSize: flagInt(a, "batch"),
                delayMs: flagInt(a, "delay-ms"),
                onProgress: p => { if (!ctx.json) ctx.stderr(`re-embedded ${p.embedded + p.failed}/${p.total}\n`); },
            });
            emit(ctx, { ok: !result.error, ...result }, () => `Re-embedded ${result.embedded} memories with ${model}${result.failed ? `, ${result.failed} failed` : ""}${result.error ? `.\nStopped: ${result.error}. Run it again to resume.` : "."}`);
            return result.error ? 1 : 0;
        }
        case "export": {
            const out = flagStr(a, "out") ?? a.positionals[2] ?? join(backupsDir(ctx), `jarvis-export-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
            const path = exportToFile(ctx, out);
            emit(ctx, { exported: path }, () => `Exported to ${path} (embeddings excluded; file is private, mode 600).`);
            return 0;
        }
        case "clear": {
            const scope = a.positionals[2] as CliClearScope | undefined;
            if (!scope || !(CLEAR_SCOPES as readonly string[]).includes(scope)) throw new UsageError(`usage: jarvis data clear <${CLEAR_SCOPES.join("|")}> [--yes]`);
            if (!await confirmClear(ctx, scope)) { ctx.stderr("Cancelled; nothing was deleted.\n"); return 1; }
            const { backup, removed } = clearWithBackup(ctx, scope);
            emit(ctx, { scope, removed, backup }, () => `Cleared ${scope}: ${Object.entries(removed).map(([k, v]) => `${v} ${k}`).join(", ")}.\nBackup saved to ${backup}`);
            return 0;
        }
        case "menu": return dataMenu(ctx);
        default: throw new UsageError(`unknown data subcommand "${cmd}" (stats, memories, conversations, reembed, export, clear)`);
    }
}

async function dataMenu(ctx: Ctx): Promise<number> {
    const ui = needUi(ctx, "menu");
    const call = async (positionals: string[], extra: Record<string, string | boolean> = {}) => {
        const saved = ctx.args;
        ctx.args = { positionals: ["data", ...positionals], flags: { ...saved.flags, ...extra } };
        try { return await run(ctx); } catch (e: any) { if (e?.name === "CancelError") throw e; ui.warn(e.message); return 1; } finally { ctx.args = saved; }
    };
    for (;;) {
        const c = await ui.select<string>({ message: "Data", options: [
            { value: "stats", label: "Statistics" }, { value: "mem", label: "Browse / search memories" }, { value: "conv", label: "Browse / search conversations" },
            { value: "export", label: "Export everything to JSON" }, { value: "clear", label: "Clear data…" }, { value: "back", label: "Back" } ] });
        try {
            if (c === "back") return 0;
            if (c === "stats") await call(["stats"]);
            if (c === "export") await call(["export"]);
            if (c === "mem" || c === "conv") {
                const noun = c === "mem" ? "memories" : "conversations";
                const q = await ui.text({ message: "Search (blank = list recent)" });
                await call(q.trim() ? [noun, "search", q.trim()] : [noun, "list"], { limit: "20" });
            }
            if (c === "clear") {
                const scope = await ui.select<string>({ message: "Clear what?", options: CLEAR_SCOPES.map(s => ({ value: s, label: s })) });
                await call(["clear", scope]);
            }
        } catch (e: any) { if (e?.name === "CancelError") return 0; throw e; }
    }
}

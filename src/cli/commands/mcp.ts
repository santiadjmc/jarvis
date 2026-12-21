import { addMcpServerConfig, getConfig, removeMcpServerConfig, updateMcpServerConfig } from "../../backend/config/admin";
import type { McpServerConfig } from "../../backend/config/schema";
import { LocalMcpManager, type McpServerStatus } from "../../backend/mcp/manager";
import { adminOpts, applyChange, emit, restartNotice, type Ctx } from "../context";
import { UsageError, flagBool, flagInt, flagStr } from "../args";
import { needUi, sub } from "../common";
import { table } from "../format";

function words(v: string | undefined): string[] | undefined {
    const items = (v ?? "").split(/\s+/).map(x => x.trim()).filter(Boolean);
    return items.length ? items : undefined;
}

function pairs(v: string | undefined): Record<string, string> | undefined {
    if (!v) return undefined;
    const out: Record<string, string> = {};
    for (const part of v.split(",").map(x => x.trim()).filter(Boolean)) {
        const i = part.indexOf("=");
        if (i <= 0) throw new UsageError(`--set-env expects NAME=value pairs separated by commas (got "${part}")`);
        out[part.slice(0, i)] = part.slice(i + 1);
    }
    return Object.keys(out).length ? out : undefined;
}

function target(s: McpServerConfig): string {
    return s.url ?? [s.command, ...(s.args ?? [])].join(" ");
}

function fields(a: Ctx["args"]): Partial<McpServerConfig> {
    const passEnv = (flagStr(a, "pass-env") ?? "").split(/[\s,]+/).filter(Boolean);
    return {
        ...(flagStr(a, "command") ? { command: flagStr(a, "command") } : {}),
        ...(words(flagStr(a, "args")) ? { args: words(flagStr(a, "args")) } : {}),
        ...(flagStr(a, "url") ? { url: flagStr(a, "url") } : {}),
        ...(flagStr(a, "cwd") ? { cwd: flagStr(a, "cwd") } : {}),
        ...(pairs(flagStr(a, "set-env")) ? { env: pairs(flagStr(a, "set-env")) } : {}),
        ...(passEnv.length ? { passEnv } : {}),
        ...(flagInt(a, "timeout") ? { timeoutMs: flagInt(a, "timeout") } : {}),
        ...(flagBool(a, "auto-approve") ? { autoApprove: true } : {}),
        ...(flagBool(a, "disabled") ? { enabled: false } : {}),
        ...(flagBool(a, "enabled") ? { enabled: true } : {}),
    };
}

export async function mcpCommand(ctx: Ctx): Promise<number> {
    const cmd = sub(ctx) ?? "list";
    const a = ctx.args;
    const id = a.positionals[2] ?? flagStr(a, "id");
    switch (cmd) {
        case "list": {
            const servers = getConfig(adminOpts(ctx)).mcpServers;
            emit(ctx, { servers }, () => servers.length
                ? table(["ID", "TRANSPORT", "TARGET", "APPROVAL", "ENABLED"], servers.map(s => [s.id, s.url ? "http" : "stdio", target(s), s.autoApprove ? "never asked" : "ask", s.enabled ? "yes" : "no"]))
                : "No local MCP servers. Add one with `jarvis mcp add <id> --command <cmd> --args \"...\"`.");
            return 0;
        }
        case "add": {
            if (!id) throw new UsageError("usage: jarvis mcp add <id> (--command CMD [--args \"A B\"] [--cwd DIR] [--set-env K=V,..] [--pass-env NAME,..] | --url http://127.0.0.1:PORT/mcp) [--auto-approve] [--timeout MS] [--disabled]");
            const server = { id, ...fields(a) };
            applyChange(ctx, () => addMcpServerConfig(server, adminOpts(ctx)));
            emit(ctx, { added: id, restartNeeded: true }, () => `Added MCP server "${id}". Its tools are exposed as ${id}__<tool> and need approval unless the autonomy level allows otherwise.\n${restartNotice(ctx)}`);
            return 0;
        }
        case "edit": {
            if (!id) throw new UsageError("usage: jarvis mcp edit <id> [same flags as add]");
            const patch = fields(a);
            if (!Object.keys(patch).length) throw new UsageError("nothing to change: pass at least one field flag");
            applyChange(ctx, () => updateMcpServerConfig(id, patch, adminOpts(ctx)));
            emit(ctx, { edited: id, fields: Object.keys(patch), restartNeeded: true }, () => `Updated MCP server "${id}".\n${restartNotice(ctx)}`);
            return 0;
        }
        case "remove": {
            if (!id) throw new UsageError("usage: jarvis mcp remove <id> [--yes]");
            if (!ctx.yes) {
                const ui = needUi(ctx, `Removing "${id}" needs confirmation: pass --yes`);
                if (!await ui.confirm({ message: `Remove MCP server "${id}"?`, initial: false })) { ui.info("Cancelled."); return 0; }
            }
            applyChange(ctx, () => removeMcpServerConfig(id, adminOpts(ctx)));
            emit(ctx, { removed: id, restartNeeded: true }, () => `Removed MCP server "${id}".\n${restartNotice(ctx)}`);
            return 0;
        }
        case "test": {
            const all = getConfig(adminOpts(ctx)).mcpServers;
            const chosen = id ? all.filter(s => s.id === id) : all.filter(s => s.enabled);
            if (id && !chosen.length) throw new UsageError(`Unknown MCP server "${id}"`);
            const results: McpServerStatus[] = [];
            for (const server of chosen) {
                const manager = new LocalMcpManager();
                manager.configure([{ ...server, enabled: true }]);
                try {
                    await manager.start();
                    results.push(manager.status()[0]);
                } finally {
                    await manager.close();
                }
            }
            emit(ctx, { results }, () => results.map(r => r.state === "connected" ? `✔ ${r.id}: ${r.tools.length} tools (${r.tools.slice(0, 8).join(", ")}${r.tools.length > 8 ? ", …" : ""})` : `✖ ${r.id}: ${r.error ?? "failed"}`).join("\n") || "No MCP servers configured.");
            return results.every(r => r.state === "connected") ? 0 : 1;
        }
        default: throw new UsageError(`unknown mcp subcommand "${cmd}" (list, add, edit, remove, test)`);
    }
}

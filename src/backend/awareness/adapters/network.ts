import { clean } from "../text";
import type { PollResult, WatcherRow } from "../types";
import type { AdapterDeps } from "./deps";
import { runServiceCheck } from "./service";

export async function pollPort(watcher: WatcherRow, deps: AdapterDeps): Promise<PollResult> {
    const { host, port, timeoutMs } = watcher.spec;
    const { events, cursor } = await runServiceCheck(watcher, deps, "port", { host, port }, async () => {
        const open = await deps.tcpConnect(host, port, timeoutMs);
        return { ok: open, detail: open ? "" : `port ${port} closed or unreachable` };
    });
    return { events, cursor };
}

export async function pollPing(watcher: WatcherRow, deps: AdapterDeps): Promise<PollResult> {
    const { host, timeoutMs } = watcher.spec;
    const { events, cursor } = await runServiceCheck(watcher, deps, "ping", { host }, async () => {
        const up = await deps.ping(host, timeoutMs);
        return { ok: up, detail: up ? "" : "no ping reply" };
    });
    return { events, cursor };
}

export async function pollHttp(watcher: WatcherRow, deps: AdapterDeps): Promise<PollResult> {
    const { url, method, expectStatus, contains, timeoutMs } = watcher.spec;
    let host = "";
    try {
        host = new URL(url).host;
    } catch {
        host = "";
    }
    const { events, cursor } = await runServiceCheck(watcher, deps, "http", { host, url: clean(url, 200) }, async () => {
        const res = await deps.fetch(url, { method, timeoutMs });
        const okStatus = expectStatus && expectStatus.length > 0 ? expectStatus.includes(res.status) : res.status >= 200 && res.status < 400;
        if (!okStatus) return { ok: false, detail: `HTTP ${res.status}` };
        if (contains) {
            const body = await res.text();
            if (!body.includes(contains)) return { ok: false, detail: "expected text missing" };
        }
        return { ok: true, detail: "" };
    });
    return { events, cursor };
}

export async function pollSelf(watcher: WatcherRow, deps: AdapterDeps): Promise<PollResult> {
    const port = watcher.spec.port ?? (parseInt(deps.env.PORT || "3000", 10) || 3000);
    const host = watcher.spec.host ?? "127.0.0.1";
    const { events, cursor } = await runServiceCheck(watcher, deps, "system", { host, port }, async () => {
        const open = await deps.tcpConnect(host, port, watcher.spec.timeoutMs);
        if (!open) return { ok: false, detail: `nothing is listening on port ${port}` };
        const maxRss = watcher.spec.maxRssMb as number | undefined;
        if (maxRss && deps.rssBytes() / 1_048_576 > maxRss) return { ok: false, detail: `memory use above ${maxRss} MB` };
        return { ok: true, detail: "" };
    });
    return { events, cursor };
}

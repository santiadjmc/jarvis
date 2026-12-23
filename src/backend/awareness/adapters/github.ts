import { clean } from "../text";
import type { NewEvent, PollResult, WatcherRow } from "../types";
import type { AdapterDeps } from "./deps";

interface RepoCursor {
    etag?: string;
    lastRunId?: number;
    last: Record<string, string>;
}

interface GithubCursor {
    repos: Record<string, RepoCursor>;
}

const FAILED = new Set(["failure", "timed_out", "startup_failure"]);

export async function pollGithub(watcher: WatcherRow, deps: AdapterDeps): Promise<PollResult> {
    const spec = watcher.spec;
    const token = deps.env[spec.tokenEnv as string]?.trim();
    if (!token) throw new Error(`GitHub token missing: set ${spec.tokenEnv} (a classic personal access token)`);
    const previous = (watcher.cursor ?? { repos: {} }) as GithubCursor;
    const next: GithubCursor = { repos: {} };
    const events: NewEvent[] = [];
    let waitMs = 0;
    const now = deps.now();
    for (const repo of spec.repos as string[]) {
        const state: RepoCursor = { ...(previous.repos?.[repo] ?? { last: {} }) };
        state.last = { ...(state.last ?? {}) };
        const headers: Record<string, string> = {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "jarvis-awareness",
        };
        if (state.etag) headers["If-None-Match"] = state.etag;
        const res = await deps.fetch(`https://api.github.com/repos/${repo}/actions/runs?status=completed&per_page=20`, { headers, timeoutMs: 15000 });
        const poll = Number(res.headers.get("x-poll-interval"));
        if (Number.isFinite(poll) && poll > 0) waitMs = Math.max(waitMs, poll * 1000);
        if (res.status === 304) {
            next.repos[repo] = state;
            continue;
        }
        if (res.status === 401 || res.status === 403) throw new Error(`GitHub rejected the token for ${repo} (HTTP ${res.status})`);
        if (res.status === 404) throw new Error(`${repo} was not found or the token cannot see it`);
        if (res.status !== 200) throw new Error(`GitHub returned HTTP ${res.status} for ${repo}`);
        const body = await res.json();
        const runs = (Array.isArray(body?.workflow_runs) ? body.workflow_runs : []) as any[];
        const etag = res.headers.get("etag") ?? undefined;
        const baseline = state.lastRunId === undefined;
        const fresh = runs.filter(r => typeof r.id === "number" && (baseline || r.id > (state.lastRunId as number))).sort((a, b) => a.id - b.id);
        for (const run of fresh) {
            const branch = clean(run.head_branch, 80);
            if (spec.branches && (spec.branches as string[]).length > 0 && !(spec.branches as string[]).includes(run.head_branch)) continue;
            const flowKey = `${run.workflow_id}:${branch}`;
            const alertKey = `ci:${repo}:${flowKey}`;
            const conclusion = String(run.conclusion ?? "");
            const facts = {
                repo, workflow: clean(run.name, 80), branch, runId: run.id, conclusion, sha: clean(run.head_sha, 40).slice(0, 7), url: clean(run.html_url, 300),
            };
            const wasFailed = state.last[flowKey] === "failed";
            if (FAILED.has(conclusion)) {
                state.last[flowKey] = "failed";
                if (!baseline) {
                    events.push({
                        source: "github", kind: "ci.failed", dedupeKey: `gh:${repo}:${run.id}`, occurredAt: Date.parse(run.updated_at) || now,
                        subject: `CI failed on ${repo}`, facts, untrusted: true, taintSources: ["github"], severityHint: 2, alertKey,
                    });
                }
            } else if (conclusion === "success") {
                state.last[flowKey] = "ok";
                if (wasFailed && !baseline) {
                    events.push({
                        source: "github", kind: "ci.recovered", dedupeKey: `gh:${repo}:${run.id}`, occurredAt: Date.parse(run.updated_at) || now,
                        subject: `CI passing on ${repo}`, facts, untrusted: true, taintSources: ["github"], severityHint: 2, alertKey, resolves: true,
                    });
                }
            }
        }
        if (runs.length > 0) state.lastRunId = Math.max(state.lastRunId ?? 0, ...runs.map(r => Number(r.id) || 0));
        else if (baseline) state.lastRunId = 0;
        if (etag) state.etag = etag;
        next.repos[repo] = state;
    }
    return { events, cursor: next, delayMs: waitMs > watcher.intervalMs ? waitMs : undefined };
}

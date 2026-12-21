import { useEffect, useState } from "react";
import {
  Button,
  Empty,
  Icon,
  Note,
  Panel,
  ScreenHeader,
  StatusPill,
  type PillTone,
} from "@/components/ui";
import { formatDuration, modelLabel, relativeTime } from "@/lib/format";
import { useConnection, useSubagents, useSubagentsStore } from "@/state/context";
import { isActive, type RunView } from "@/state/subagentsStore";
import type { SubagentStatus } from "@shared/protocol";

const STATUS: Record<SubagentStatus, { tone: PillTone; label: string }> = {
  queued: { tone: "neutral", label: "Queued" },
  running: { tone: "info", label: "Running" },
  succeeded: { tone: "success", label: "Done" },
  failed: { tone: "danger", label: "Failed" },
  cancelled: { tone: "neutral", label: "Cancelled" },
  timeout: { tone: "warning", label: "Timed out" },
};

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function elapsed(run: RunView, now: number): string | null {
  const start = run.startedAt ?? (isActive(run.status) ? undefined : run.createdAt);
  if (!start) return null;
  return formatDuration((run.finishedAt ?? now) - start);
}

function RunCard({ run, now }: { run: RunView; now: number }) {
  const store = useSubagentsStore();
  const cancelling = useSubagents((state) => state.cancelling.includes(run.runId));
  const [open, setOpen] = useState(false);
  const status = STATUS[run.status];
  const active = isActive(run.status);
  const time = elapsed(run, now);
  const tokens = run.usage ? run.usage.promptTokens + run.usage.completionTokens : 0;
  const body = run.result ?? run.error ?? "";

  return (
    <li className="run" data-status={run.status} data-testid={`run-${run.runId}`}>
      <div className="run__top">
        <Icon name="bot" size={16} />
        <p className="run__agent">{run.agent}</p>
        <StatusPill tone={status.tone} pulse={run.status === "running"}>
          {status.label}
        </StatusPill>
        {active ? (
          <Button
            size="sm"
            variant="ghost"
            loading={cancelling}
            onClick={() => store.getState().cancel(run.runId)}
          >
            Cancel
          </Button>
        ) : null}
      </div>
      <p className="run__task">{run.task || "Starting…"}</p>
      <p className="run__meta">
        {run.mode === "background" ? "Background" : "Waiting on it"}
        {run.model ? ` · ${modelLabel(run.model)}` : ""}
        {time ? ` · ${time}` : ""}
        {run.step ? ` · step ${run.step}` : ""}
        {tokens > 0 ? ` · ${tokens.toLocaleString()} tokens` : ""}
        {!active ? ` · ${relativeTime(run.finishedAt ?? run.createdAt, now)} ago` : ""}
      </p>
      {run.tool && active ? (
        <p className="run__tool">
          <Icon name="tool" size={13} /> Using {run.tool}
        </p>
      ) : null}
      {active && run.output ? <pre className="run__output">{run.output}</pre> : null}
      {run.tainted ? (
        <p className="run__warning">This run read untrusted content. Treat its result with care.</p>
      ) : null}
      {!active && body ? (
        <>
          <button type="button" className="run__toggle" onClick={() => setOpen((value) => !value)}>
            <Icon name={open ? "chevronDown" : "chevronRight"} size={14} />
            {run.error && !run.result ? "Error" : "Result"}
          </button>
          {open ? <pre className="run__output">{body}</pre> : null}
        </>
      ) : null}
    </li>
  );
}

export function SubagentsScreen() {
  const store = useSubagentsStore();
  const connected = useConnection((state) => state.phase === "connected");
  const order = useSubagents((state) => state.order);
  const runs = useSubagents((state) => state.runs);
  const loaded = useSubagents((state) => state.loaded);
  const loading = useSubagents((state) => state.loading);
  const error = useSubagents((state) => state.error);
  const list = order.map((id) => runs[id]).filter(Boolean);
  const live = list.filter((run) => isActive(run.status));
  const past = list.filter((run) => !isActive(run.status));
  const now = useNow(live.length > 0);

  useEffect(() => {
    void store.getState().load();
  }, [store]);

  return (
    <div className="screen">
      <ScreenHeader
        title="Subagents"
        subtitle="Helpers Jarvis starts for longer or parallel work. Active runs update live."
        actions={
          <Button
            icon={<Icon name="refresh" size={14} />}
            loading={loading}
            disabled={!connected}
            onClick={() => void store.getState().load()}
          >
            Refresh
          </Button>
        }
      />
      <div className="screen__column">
        {error ? <Note tone="danger">{error}</Note> : null}
        <Panel title={`Active${live.length ? ` (${live.length})` : ""}`}>
          {live.length === 0 ? (
            <Empty>{loaded ? "Nothing is running right now." : "Loading…"}</Empty>
          ) : (
            <ul className="runs">
              {live.map((run) => (
                <RunCard key={run.runId} run={run} now={now} />
              ))}
            </ul>
          )}
        </Panel>
        <Panel title="History">
          {past.length === 0 ? (
            <Empty>{loaded ? "No finished runs yet." : "Loading…"}</Empty>
          ) : (
            <ul className="runs">
              {past.map((run) => (
                <RunCard key={run.runId} run={run} now={now} />
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </div>
  );
}

import { useEffect, useState, type FormEvent } from "react";
import type { MemoryItem } from "@shared/protocol";
import {
  Button,
  ConfirmDialog,
  Empty,
  Icon,
  Input,
  Note,
  Panel,
  ScreenHeader,
} from "@/components/ui";
import { formatBytes, relativeTime } from "@/lib/format";
import { useConnection, useData, useDataStore, useUiStore } from "@/state/context";
import { problemText } from "@/state/dataStore";

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <dd className="stat__value">{value}</dd>
      <dt className="stat__label">{label}</dt>
    </div>
  );
}

function Overview() {
  const stats = useData((state) => state.stats);
  const problem = useData((state) => state.statsProblem);
  const text = problemText(problem);
  return (
    <Panel title="Overview">
      {text ? <Note tone={problem === "failed" ? "danger" : "warning"}>{text}</Note> : null}
      {stats ? (
        <dl className="stats">
          <Stat label="Memories" value={stats.memories.total.toLocaleString()} />
          <Stat label="Pinned" value={stats.memories.pinned.toLocaleString()} />
          <Stat label="Untrusted" value={stats.memories.untrusted.toLocaleString()} />
          <Stat label="Chats" value={stats.conversations.conversations.toLocaleString()} />
          <Stat label="Messages" value={stats.conversations.messages.toLocaleString()} />
          <Stat label="Tasks" value={stats.tasks.toLocaleString()} />
          <Stat label="Calendar events" value={stats.events.toLocaleString()} />
          <Stat label="Subagent runs" value={stats.subagentRuns.toLocaleString()} />
          <Stat label="Database size" value={formatBytes(stats.dbSizeBytes)} />
        </dl>
      ) : !problem ? (
        <Empty>Loading…</Empty>
      ) : null}
    </Panel>
  );
}

function MemoryRow({ memory, onDelete }: { memory: MemoryItem; onDelete(): void }) {
  const [now] = useState(() => Date.now());
  return (
    <li className="memory" data-testid={`memory-${memory.id}`}>
      <div className="memory__main">
        <p className="memory__text">{memory.content}</p>
        <p className="memory__meta">
          {memory.type}
          {memory.source ? ` · ${memory.source}` : ""} · {relativeTime(memory.createdAt, now)}
          {memory.pinned ? <span className="tag">Pinned</span> : null}
          {memory.untrusted ? <span className="tag tag--warn">Untrusted</span> : null}
        </p>
      </div>
      <Button
        size="sm"
        variant="ghost"
        aria-label={`Delete memory: ${memory.content.slice(0, 40)}`}
        icon={<Icon name="trash" size={14} />}
        onClick={onDelete}
      />
    </li>
  );
}

function Memories() {
  const data = useDataStore();
  const memories = useData((state) => state.memories);
  const query = useData((state) => state.query);
  const hasMore = useData((state) => state.hasMore);
  const loading = useData((state) => state.memoriesLoading);
  const problem = useData((state) => state.memoriesProblem);
  const detail = useData((state) => state.memoriesError);
  const actionError = useData((state) => state.actionError);
  const deleting = useData((state) => state.deleting);
  const [text, setText] = useState(query);
  const [doomed, setDoomed] = useState<MemoryItem | null>(null);
  const message = problemText(problem, detail);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void data.getState().search(text);
  };

  return (
    <Panel title="Memories">
      <form className="search-row" onSubmit={submit} role="search">
        <Input
          label="Search memories"
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder="Search by keyword"
        />
        <Button type="submit" icon={<Icon name="search" size={14} />}>
          Search
        </Button>
        {query ? (
          <Button
            variant="ghost"
            onClick={() => {
              setText("");
              void data.getState().search("");
            }}
          >
            Clear
          </Button>
        ) : null}
      </form>
      {message ? <Note tone={problem === "failed" ? "danger" : "warning"}>{message}</Note> : null}
      {actionError ? <Note tone="danger">{actionError}</Note> : null}
      {!message && !loading && memories.length === 0 ? (
        <Empty>
          {query ? "Nothing matches that search." : "Jarvis has not saved any memories."}
        </Empty>
      ) : null}
      <ul className="memories">
        {memories.map((memory) => (
          <MemoryRow key={memory.id} memory={memory} onDelete={() => setDoomed(memory)} />
        ))}
      </ul>
      {hasMore ? (
        <Button loading={loading} onClick={() => void data.getState().loadMemories(false)}>
          Show more
        </Button>
      ) : null}
      <ConfirmDialog
        open={doomed !== null}
        title="Delete this memory?"
        confirmLabel="Delete"
        busy={doomed ? deleting.includes(doomed.id) : false}
        onCancel={() => setDoomed(null)}
        onConfirm={() => {
          if (!doomed) return;
          void data
            .getState()
            .removeMemory(doomed.id)
            .then(() => setDoomed(null));
        }}
      >
        <p>Jarvis will forget this. It cannot be undone.</p>
        {doomed ? <blockquote className="confirm-quote">{doomed.content}</blockquote> : null}
      </ConfirmDialog>
    </Panel>
  );
}

function Conversations() {
  const data = useDataStore();
  const ui = useUiStore();
  const working = useData((state) => state.working);
  const progress = useData((state) => state.progress);
  const lastExport = useData((state) => state.lastExport);
  const error = useData((state) => state.actionError);
  const chats = useData((state) => state.stats?.conversations.conversations);
  const [confirming, setConfirming] = useState(false);

  const runExport = async () => {
    const path = await data.getState().exportChats();
    if (path) ui.getState().pushToast({ tone: "success", title: "Chats exported", message: path });
  };

  return (
    <Panel title="Chats">
      <p className="settings-block__hint">
        Export every chat to a file in your Downloads folder, or remove them all from the server.
      </p>
      <div className="settings-form__actions">
        <Button
          icon={<Icon name="download" size={14} />}
          loading={working === "export"}
          disabled={working !== null}
          onClick={() => void runExport()}
        >
          Export all chats
        </Button>
        <Button
          variant="danger"
          icon={<Icon name="trash" size={14} />}
          disabled={working !== null}
          onClick={() => setConfirming(true)}
        >
          Delete all chats
        </Button>
      </div>
      {progress ? (
        <p className="settings-block__hint" role="status">
          {progress}
        </p>
      ) : null}
      {lastExport ? <p className="settings-block__hint">Saved to {lastExport}</p> : null}
      {error ? <Note tone="danger">{error}</Note> : null}
      <ConfirmDialog
        open={confirming}
        title="Delete all chats?"
        confirmLabel="Delete everything"
        busy={working === "clear"}
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          void data
            .getState()
            .clearChats()
            .then((removed) => {
              setConfirming(false);
              if (removed !== null) {
                ui.getState().pushToast({
                  tone: "success",
                  title: "Chats deleted",
                  message: `${removed} ${removed === 1 ? "chat" : "chats"} removed.`,
                });
              }
            });
        }}
      >
        <p>
          This permanently deletes {chats === undefined ? "all your chats" : `all ${chats} chats`}{" "}
          and their messages from the server. Memories are not touched. Export first if you might
          want them back.
        </p>
      </ConfirmDialog>
    </Panel>
  );
}

export function MemoryScreen() {
  const store = useDataStore();
  const connected = useConnection((state) => state.phase === "connected");
  useEffect(() => {
    void store.getState().loadStats();
    void store.getState().loadMemories(true);
  }, [store]);

  return (
    <div className="screen">
      <ScreenHeader
        title="Memory and data"
        subtitle="What Jarvis remembers and keeps on the server."
        actions={
          <Button
            icon={<Icon name="refresh" size={14} />}
            disabled={!connected}
            onClick={() => {
              void store.getState().loadStats();
              void store.getState().loadMemories(true);
            }}
          >
            Refresh
          </Button>
        }
      />
      <div className="screen__column">
        <Overview />
        <Memories />
        <Conversations />
      </div>
    </div>
  );
}

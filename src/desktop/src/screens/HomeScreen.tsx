import { useEffect, useState } from "react";
import { AlertList } from "@/components/alerts/AlertList";
import { BriefingCard } from "@/components/briefing/BriefingCard";
import { WidgetStrip } from "@/components/widgets/WidgetStrip";
import { Button, Empty, Icon, Note, Panel, StatusPill } from "@/components/ui";
import {
  clockTime,
  dayLabel,
  featureLabel,
  greeting,
  hostLabel,
  modelLabel,
  relativeTime,
  repeatLabel,
} from "@/lib/format";
import {
  useAgenda,
  useAgendaStore,
  useBriefingStore,
  useCatalog,
  useChatStore,
  useConnection,
  useProactive,
  useServer,
  useSessions,
  useSubagents,
  useUiStore,
} from "@/state/context";
import { autonomyLabel } from "@/lib/widgetData";
import { PROACTIVE_SESSION_ID } from "@/state/sessionsStore";
import { isActive } from "@/state/subagentsStore";

const REFRESH_MS = 60_000;
const RECENT_CHATS = 5;

function useClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), REFRESH_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function Today({ now }: { now: number }) {
  const tasks = useAgenda((state) => state.tasks);
  const events = useAgenda((state) => state.events);
  const loaded = useAgenda((state) => state.loaded);
  const unsupported = useAgenda((state) => state.unsupported);
  const error = useAgenda((state) => state.error);
  const items = [
    ...events.map((event) => ({
      key: `e-${event.id}`,
      at: event.startAt,
      kind: "event" as const,
      title: event.title,
      detail: event.location,
      repeat: null as string | null,
      failed: false,
    })),
    ...tasks.map((task) => ({
      key: `t-${task.id}`,
      at: task.dueAt,
      kind: "task" as const,
      title: task.instructions,
      detail: task.status === "failed" ? task.lastError : null,
      repeat: repeatLabel(task.recurringEveryMs),
      failed: task.status === "failed",
    })),
  ].sort((a, b) => a.at - b.at);

  return (
    <Panel title="Coming up" className="home__card home__card--wide">
      {unsupported ? (
        <Note tone="warning">
          This server is too old to share your schedule. Update the Jarvis server to see it here.
        </Note>
      ) : error && !loaded ? (
        <Note tone="danger">{error}</Note>
      ) : null}
      {loaded && items.length === 0 && !unsupported && !error ? (
        <Empty>Nothing scheduled for the next two days.</Empty>
      ) : null}
      <ul className="agenda">
        {items.map((item) => (
          <li key={item.key} className="agenda__item" data-kind={item.kind}>
            <Icon name={item.kind === "event" ? "calendar" : "clock"} size={16} />
            <div className="agenda__main">
              <p className="agenda__title">{item.title}</p>
              {item.detail ? <p className="agenda__detail">{item.detail}</p> : null}
            </div>
            <div className="agenda__when">
              <span>{dayLabel(item.at, now)}</span>
              <span>
                {clockTime(item.at)}
                {item.repeat ? ` · ${item.repeat}` : ""}
              </span>
              {item.failed ? <span className="tag tag--warn">Failed</span> : null}
            </div>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function FromJarvis({ now }: { now: number }) {
  const ui = useUiStore();
  const chat = useChatStore();
  const recent = useProactive((state) => state.recent);
  const unread = useProactive((state) => state.unread.length);
  const open = () => {
    ui.getState().setView("chat");
    void chat.getState().openSession(PROACTIVE_SESSION_ID);
  };
  return (
    <Panel
      title={`From Jarvis${unread > 0 ? ` (${unread} new)` : ""}`}
      className="home__card"
      actions={
        <Button size="sm" variant="ghost" onClick={open}>
          Open
        </Button>
      }
    >
      {recent.length === 0 ? (
        <Empty>No new messages. Reminders and scheduled results show up here.</Empty>
      ) : (
        <ul className="feed">
          {recent.slice(0, 4).map((entry) => (
            <li key={entry.id} className="feed__item">
              <p className="feed__title">
                {entry.title.trim() || "Jarvis"}
                {entry.status === "failed" ? <span className="tag tag--warn">Failed</span> : null}
                <span className="feed__time">{relativeTime(entry.firedAt, now)}</span>
              </p>
              <p className="feed__body">{entry.content.replace(/\s+/g, " ").slice(0, 160)}</p>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function RecentChats({ now }: { now: number }) {
  const ui = useUiStore();
  const chat = useChatStore();
  const items = useSessions((state) => state.items)
    .filter((item) => item.sessionId !== PROACTIVE_SESSION_ID)
    .slice(0, RECENT_CHATS);
  const loaded = useSessions((state) => state.loaded);
  const start = () => {
    ui.getState().focusComposer();
    chat.getState().newChat();
  };
  return (
    <Panel
      title="Recent chats"
      className="home__card"
      actions={
        <Button size="sm" icon={<Icon name="newChat" size={14} />} onClick={start}>
          New chat
        </Button>
      }
    >
      {loaded && items.length === 0 ? <Empty>No chats yet. Start one.</Empty> : null}
      <ul className="feed">
        {items.map((item) => (
          <li key={item.sessionId}>
            <button
              type="button"
              className="feed__link"
              onClick={() => {
                ui.getState().setView("chat");
                void chat.getState().openSession(item.sessionId);
              }}
            >
              <span className="feed__title">
                {item.title}
                <span className="feed__time">{relativeTime(item.updatedAt, now)}</span>
              </span>
              <span className="feed__body">{item.preview}</span>
            </button>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function Status() {
  const ui = useUiStore();
  const url = useConnection((state) => state.url);
  const connected = useConnection((state) => state.connected);
  const roles = useCatalog((state) => state.roles);
  const running = useSubagents(
    (state) => Object.values(state.runs).filter((run) => isActive(run.status)).length,
  );
  const autonomy = useServer((state) => state.autonomy);
  const google = useServer((state) => state.google);
  if (!connected) return null;
  return (
    <Panel title="Status" className="home__card">
      <dl className="facts">
        <div className="facts__row">
          <dt>Server</dt>
          <dd>{hostLabel(url)}</dd>
        </div>
        <div className="facts__row">
          <dt>Fast model</dt>
          <dd>{roles ? modelLabel(roles.fast) : "…"}</dd>
        </div>
        <div className="facts__row">
          <dt>Deep model</dt>
          <dd>{roles ? modelLabel(roles.deep) : "…"}</dd>
        </div>
        <div className="facts__row">
          <dt>Subagents</dt>
          <dd>
            <button
              type="button"
              className="link-button"
              onClick={() => ui.getState().setView("subagents")}
            >
              {running === 0 ? "None running" : `${running} running`}
            </button>
          </dd>
        </div>
        <div className="facts__row">
          <dt>Autonomy</dt>
          <dd>{autonomyLabel(autonomy)}</dd>
        </div>
        {google !== null ? (
          <div className="facts__row">
            <dt>Google</dt>
            <dd>{google ? "Connected" : "Not connected"}</dd>
          </div>
        ) : null}
      </dl>
      {connected.features.length > 0 ? (
        <ul className="chips chips--small">
          {connected.features.map((feature) => (
            <li key={feature} className="chip">
              {featureLabel(feature)}
            </li>
          ))}
        </ul>
      ) : null}
    </Panel>
  );
}

export function HomeScreen() {
  const agenda = useAgendaStore();
  const briefing = useBriefingStore();
  const connected = useConnection((state) => state.connected);
  const now = useClock();

  useEffect(() => {
    void agenda.getState().load();
    const timer = setInterval(() => void agenda.getState().load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [agenda]);

  if (!connected) return null;
  return (
    <div className="home">
      <header className="home__header">
        <div>
          <h1 className="home__title">{greeting(now)}</h1>
          <p className="home__subtitle">
            {new Date(now).toLocaleDateString(undefined, {
              weekday: "long",
              month: "long",
              day: "numeric",
            })}
          </p>
        </div>
        <div className="home__header-actions">
          <Button
            size="sm"
            icon={<Icon name="sunrise" size={14} />}
            onClick={() => void briefing.getState().briefNow()}
          >
            Brief me now
          </Button>
          <StatusPill tone="success">Connected</StatusPill>
        </div>
      </header>
      <div className="home__alerts">
        <AlertList now={now} />
      </div>
      <div className="home__briefing">
        <BriefingCard />
      </div>
      <WidgetStrip className="home__strip" />
      <div className="home__grid">
        <Today now={now} />
        <div className="home__stack">
          <FromJarvis now={now} />
          <Status />
        </div>
        <RecentChats now={now} />
      </div>
    </div>
  );
}

import { useEffect } from "react";
import { Icon, type IconName } from "@/components/ui";
import { useNow } from "@/components/presence/useNow";
import { modelLabel, relativeTime } from "@/lib/format";
import { autonomyLabel, nextItems, untilLabel, voiceSummary } from "@/lib/widgetData";
import { WIDGET_LABELS, type WidgetKind } from "@/lib/widgets";
import {
  useAgenda,
  useAgendaStore,
  useCatalog,
  useConnection,
  useServer,
  useSubagents,
  useVoice,
  useWeather,
  useWeatherStore,
  useWidgets,
} from "@/state/context";
import { isActive } from "@/state/subagentsStore";
import { weatherLine } from "@/lib/briefing";

const ICONS: Record<WidgetKind, IconName> = {
  next: "calendar",
  weather: "weather",
  status: "zap",
  voice: "voice",
  proactive: "bell",
};

const WEATHER_REFRESH_MS = 15 * 60_000;
const AGENDA_REFRESH_MS = 5 * 60_000;

function Tile({
  kind,
  tone,
  children,
}: {
  kind: WidgetKind;
  tone?: "warning" | "live";
  children: React.ReactNode;
}) {
  return (
    <section
      className="wg"
      data-kind={kind}
      data-tone={tone}
      aria-label={WIDGET_LABELS[kind].title}
    >
      <header className="wg__head">
        <Icon name={ICONS[kind]} size={13} />
        <h3 className="wg__title">{WIDGET_LABELS[kind].title}</h3>
      </header>
      <div className="wg__body">{children}</div>
    </section>
  );
}

export function NextWidget() {
  const agenda = useAgendaStore();
  const events = useAgenda((state) => state.events);
  const tasks = useAgenda((state) => state.tasks);
  const loaded = useAgenda((state) => state.loaded);
  const unsupported = useAgenda((state) => state.unsupported);
  const connected = useConnection((state) => state.connected);
  const now = useNow(60_000);
  useEffect(() => {
    if (!connected) return;
    void agenda.getState().load();
    const timer = setInterval(() => void agenda.getState().load(), AGENDA_REFRESH_MS);
    return () => clearInterval(timer);
  }, [agenda, connected]);
  const items = nextItems(events, tasks, now);
  return (
    <Tile kind="next">
      {unsupported ? (
        <p className="wg__muted">Schedule not available on this server.</p>
      ) : !loaded ? (
        <p className="wg__muted">Loading…</p>
      ) : items.length === 0 ? (
        <p className="wg__muted">Nothing scheduled soon.</p>
      ) : (
        <ul className="wg__list">
          {items.map((item) => (
            <li key={item.key} className="wg__row">
              <Icon name={item.kind === "event" ? "calendar" : "clock"} size={13} />
              <span className="wg__text">{item.title}</span>
              <span className="wg__when">{untilLabel(item.at, now)}</span>
            </li>
          ))}
        </ul>
      )}
    </Tile>
  );
}

export function WeatherWidget() {
  const weather = useWeatherStore();
  const location = useWidgets((state) => state.settings.weatherLocation);
  const report = useWeather((state) => state.report);
  const unsupported = useWeather((state) => state.unsupported);
  const error = useWeather((state) => state.error);
  const connected = useConnection((state) => state.connected);
  useEffect(() => {
    if (!connected) return;
    void weather.getState().load(location);
    const timer = setInterval(
      () => void weather.getState().load(location, { force: true }),
      WEATHER_REFRESH_MS,
    );
    return () => clearInterval(timer);
  }, [weather, connected, location]);
  return (
    <Tile kind="weather">
      {report ? (
        <>
          <p className="wg__big">{Math.round(report.tempC)}°C</p>
          <p className="wg__muted">
            {report.location}
            {report.description ? ` · ${weatherLine(report).split(",")[0]}` : ""}
          </p>
        </>
      ) : unsupported ? (
        <p className="wg__muted">This server cannot share weather yet.</p>
      ) : error ? (
        <p className="wg__muted">Weather is not available right now.</p>
      ) : (
        <p className="wg__muted">Loading…</p>
      )}
    </Tile>
  );
}

export function StatusWidget() {
  const connected = useConnection((state) => state.connected);
  const roles = useCatalog((state) => state.roles);
  const running = useSubagents(
    (state) => Object.values(state.runs).filter((run) => isActive(run.status)).length,
  );
  const autonomy = useServer((state) => state.autonomy);
  return (
    <Tile kind="status" tone={connected ? undefined : "warning"}>
      <dl className="wg__facts">
        <div>
          <dt>Link</dt>
          <dd>{connected ? "Online" : "Offline"}</dd>
        </div>
        <div>
          <dt>Model</dt>
          <dd>{roles ? modelLabel(roles.fast) : "…"}</dd>
        </div>
        <div>
          <dt>Subagents</dt>
          <dd>{running === 0 ? "None running" : `${running} running`}</dd>
        </div>
        <div>
          <dt>Autonomy</dt>
          <dd>{autonomyLabel(autonomy)}</dd>
        </div>
      </dl>
    </Tile>
  );
}

export function VoiceWidget() {
  const phase = useVoice((state) => state.info?.phase ?? "off");
  const paused = useVoice((state) => state.info?.paused ?? false);
  const micLive = useVoice((state) => state.info?.micLive ?? false);
  const wake = useVoice((state) => state.settings.wakeEnabled);
  const ptt = useVoice((state) => state.settings.pttEnabled);
  const live =
    phase === "listening" ||
    phase === "speaking" ||
    phase === "transcribing" ||
    phase === "followUp";
  return (
    <Tile kind="voice" tone={live ? "live" : undefined}>
      <p className="wg__big wg__big--small">{voiceSummary(phase, paused, wake, ptt)}</p>
      <p className="wg__muted">
        {micLive ? "Microphone on" : "Microphone off"}
        {wake ? " · wake word on" : ""}
      </p>
    </Tile>
  );
}

export function ProactiveWidget() {
  const feed = useWidgets((state) => state.feed);
  const now = useNow(60_000);
  const entry = feed.proactive;
  return (
    <Tile kind="proactive">
      {entry ? (
        <>
          <p className="wg__lead">
            {entry.title.trim() !== "" ? entry.title : "Jarvis"}
            {feed.unread > 0 ? <span className="wg__badge">New</span> : null}
          </p>
          <p className="wg__clamp">{entry.content.replace(/\s+/g, " ").slice(0, 180)}</p>
          <p className="wg__muted">{relativeTime(entry.firedAt, now)}</p>
        </>
      ) : (
        <p className="wg__muted">Nothing from Jarvis yet.</p>
      )}
    </Tile>
  );
}

export function WidgetTile({ kind }: { kind: WidgetKind }) {
  switch (kind) {
    case "next":
      return <NextWidget />;
    case "weather":
      return <WeatherWidget />;
    case "status":
      return <StatusWidget />;
    case "voice":
      return <VoiceWidget />;
    default:
      return <ProactiveWidget />;
  }
}

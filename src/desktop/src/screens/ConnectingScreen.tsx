import { useEffect, useState } from "react";
import { Button, Icon, Loader, Panel } from "@/components/ui";
import { hostLabel } from "@/lib/format";
import { useConnection, useConnectionStore } from "@/state/context";

function Countdown({ totalMs, attempt }: { totalMs: number; attempt: number }) {
  const [end] = useState(() => Date.now() + totalMs);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.ceil(Math.max(0, end - now) / 1000);
  return (
    <p className="status-card__meta">
      {seconds > 0 ? `Trying again in ${seconds}s` : "Trying again now"}
      {attempt > 1 ? ` (attempt ${attempt})` : ""}
    </p>
  );
}

export function ConnectingScreen() {
  const store = useConnectionStore();
  const phase = useConnection((state) => state.phase);
  const url = useConnection((state) => state.url);
  const failure = useConnection((state) => state.failure);
  const attempt = useConnection((state) => state.attempt);
  const retryInMs = useConnection((state) => state.retryInMs);
  const host = hostLabel(url);

  return (
    <div className="center-stage">
      <Panel variant="glass" className="status-card">
        {phase === "reconnecting" && failure ? (
          <>
            <div className="status-card__icon status-card__icon--warning">
              <Icon name="wifiOff" size={26} />
            </div>
            <h1 className="status-card__title">{failure.title}</h1>
            <p className="status-card__text">{failure.message}</p>
            {retryInMs !== null ? (
              <Countdown key={attempt} totalMs={retryInMs} attempt={attempt} />
            ) : null}
          </>
        ) : (
          <Loader title="Connecting" detail={host ? `to ${host}` : undefined} />
        )}
        <div className="status-card__actions">
          <Button variant="ghost" onClick={() => void store.getState().disconnect()}>
            Stop
          </Button>
        </div>
      </Panel>
    </div>
  );
}

export function DisconnectedScreen() {
  const store = useConnectionStore();
  const hasStoredKey = useConnection((state) => state.hasStoredKey);
  const url = useConnection((state) => state.url);
  return (
    <div className="center-stage">
      <Panel variant="glass" className="status-card">
        <div className="status-card__icon">
          <Icon name="unplug" size={26} />
        </div>
        <h1 className="status-card__title">Disconnected</h1>
        <p className="status-card__text">
          {hasStoredKey && url
            ? `You are not connected to ${hostLabel(url)}.`
            : "You are not connected to a server."}
        </p>
        <div className="status-card__actions">
          {hasStoredKey && url ? (
            <Button variant="primary" onClick={() => void store.getState().reconnect()}>
              Reconnect
            </Button>
          ) : null}
          <Button variant="secondary" onClick={() => void store.getState().forget()}>
            Use another server
          </Button>
        </div>
      </Panel>
    </div>
  );
}

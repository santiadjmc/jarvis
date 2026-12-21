import { useState } from "react";
import { Icon, Panel, StatusPill } from "@/components/ui";
import { clockSkewLabel, featureLabel, hostLabel } from "@/lib/format";
import { useConnection } from "@/state/context";

export function HomeScreen() {
  const connected = useConnection((state) => state.connected);
  const url = useConnection((state) => state.url);
  const appVersion = useConnection((state) => state.appVersion);
  const [now] = useState(() => Date.now());
  if (!connected) return null;

  return (
    <div className="home">
      <header className="home__header">
        <div>
          <h1 className="home__title">Welcome back</h1>
          <p className="home__subtitle">Jarvis is connected and ready.</p>
        </div>
        <StatusPill tone="success">Connected</StatusPill>
      </header>
      <div className="home__grid">
        <Panel title="Server" className="home__card">
          <dl className="facts">
            <div className="facts__row">
              <dt>Address</dt>
              <dd>{hostLabel(url)}</dd>
            </div>
            <div className="facts__row">
              <dt>Protocol</dt>
              <dd>jarvis.v1</dd>
            </div>
            <div className="facts__row">
              <dt>Session</dt>
              <dd className="mono">{connected.clientId}</dd>
            </div>
            <div className="facts__row">
              <dt>Device</dt>
              <dd className="mono">{connected.deviceId ?? "not registered"}</dd>
            </div>
            <div className="facts__row">
              <dt>Server clock</dt>
              <dd>
                {new Date(connected.serverTime).toLocaleString()} (
                {clockSkewLabel(connected.serverTime, now)})
              </dd>
            </div>
            {appVersion ? (
              <div className="facts__row">
                <dt>App version</dt>
                <dd>{appVersion}</dd>
              </div>
            ) : null}
          </dl>
        </Panel>
        <Panel title="Features" className="home__card">
          {connected.features.length === 0 ? (
            <p className="muted">The server did not report any optional features.</p>
          ) : (
            <ul className="chips">
              {connected.features.map((feature) => (
                <li key={feature} className="chip">
                  <Icon name="check" size={13} />
                  {featureLabel(feature)}
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </div>
  );
}

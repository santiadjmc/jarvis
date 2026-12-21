import { useEffect, useId, useState } from "react";
import { Icon, Note, Panel, Switch } from "@/components/ui";
import { ANCHORS, ANCHOR_LABELS, WIDGET_KINDS, WIDGET_LABELS, type Anchor } from "@/lib/widgets";
import { useWidgets, useWidgetsStore } from "@/state/context";

function LocationField() {
  const widgets = useWidgetsStore();
  const saved = useWidgets((state) => state.settings.weatherLocation);
  const [text, setText] = useState(saved);
  const id = useId();
  const commit = () => {
    if (text.trim() !== saved) void widgets.getState().update({ weatherLocation: text.trim() });
  };
  return (
    <label className="settings-field" htmlFor={id}>
      Weather location
      <input
        id={id}
        type="text"
        value={text}
        placeholder="Detect from the server"
        maxLength={100}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
        }}
      />
    </label>
  );
}

export function WidgetsSection() {
  const widgets = useWidgetsStore();
  const settings = useWidgets((state) => state.settings);
  const monitors = useWidgets((state) => state.monitors);
  const error = useWidgets((state) => state.error);
  const anchorId = useId();
  const monitorId = useId();
  const opacityId = useId();
  useEffect(() => {
    void widgets.getState().refreshMonitors();
  }, [widgets]);
  const update = (patch: Partial<typeof settings>) => void widgets.getState().update(patch);
  return (
    <Panel title="Widgets" actions={<Icon name="pin" size={16} />}>
      <Switch
        label="Show the widget window"
        description="A small always-available window with the widgets below. Drag it by its top bar; drop it near a corner to pin it there. Also in the tray menu."
        checked={settings.enabled}
        onChange={(value) => update({ enabled: value })}
      />
      <Switch
        label="Open it when Jarvis starts"
        checked={settings.startWithApp}
        onChange={(value) => update({ startWithApp: value })}
      />
      <Switch
        label="Show widgets on Home and Presence"
        checked={settings.strip}
        onChange={(value) => update({ strip: value })}
      />
      <div className="settings-block">
        <p className="settings-block__title">Which widgets</p>
        <ul className="widget-picks">
          {WIDGET_KINDS.map((kind) => (
            <li key={kind}>
              <label className="widget-pick" title={WIDGET_LABELS[kind].hint}>
                <input
                  type="checkbox"
                  checked={settings.items.includes(kind)}
                  onChange={(event) =>
                    void widgets.getState().toggleItem(kind, event.target.checked)
                  }
                />
                {WIDGET_LABELS[kind].title}
              </label>
            </li>
          ))}
        </ul>
      </div>
      <div className="settings-grid">
        <label className="settings-field" htmlFor={anchorId}>
          Position
          <select
            id={anchorId}
            value={settings.anchor}
            onChange={(event) => update({ anchor: event.target.value as Anchor })}
          >
            {ANCHORS.map((anchor) => (
              <option key={anchor} value={anchor}>
                {ANCHOR_LABELS[anchor]}
              </option>
            ))}
          </select>
        </label>
        <label className="settings-field" htmlFor={monitorId}>
          Display
          <select
            id={monitorId}
            value={settings.monitor ?? ""}
            onChange={(event) => update({ monitor: event.target.value || null })}
          >
            <option value="">Main display</option>
            {monitors.map((monitor) => (
              <option key={monitor.key} value={monitor.key}>
                {monitor.name} ({monitor.width}×{monitor.height}){monitor.primary ? " · main" : ""}
              </option>
            ))}
          </select>
        </label>
        <label className="settings-field" htmlFor={opacityId}>
          Opacity {Math.round(settings.opacity * 100)}%
          <input
            id={opacityId}
            type="range"
            min={30}
            max={100}
            step={5}
            value={Math.round(settings.opacity * 100)}
            onChange={(event) => update({ opacity: Number(event.target.value) / 100 })}
          />
        </label>
        <LocationField key={settings.weatherLocation} />
      </div>
      <Switch
        label="Keep it above other windows"
        checked={settings.alwaysOnTop}
        onChange={(value) => update({ alwaysOnTop: value })}
      />
      <Switch
        label="Let clicks go through it"
        description="The widget window ignores the mouse so it never gets in your way. Turn it off here or from the tray menu to move or click it again."
        checked={settings.clickThrough}
        onChange={(value) => update({ clickThrough: value })}
      />
      {error ? <Note tone="danger">{error}</Note> : null}
    </Panel>
  );
}

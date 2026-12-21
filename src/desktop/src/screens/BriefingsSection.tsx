import { Button, Icon, Note, Panel, Switch } from "@/components/ui";
import { parseHm } from "@/lib/briefing";
import { useBriefing, useBriefingStore, useVoice } from "@/state/context";

function TimeField({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string;
  value: string;
  onChange(value: string): void;
  disabled?: boolean;
}) {
  return (
    <label className="settings-field">
      {label}
      <input
        type="time"
        value={value}
        disabled={disabled}
        onChange={(event) => {
          if (parseHm(event.target.value) !== null) onChange(event.target.value);
        }}
      />
    </label>
  );
}

export function BriefingsSection() {
  const briefing = useBriefingStore();
  const settings = useBriefing((state) => state.settings);
  const error = useBriefing((state) => state.error);
  const speakMode = useVoice((state) => state.settings.speakMode);
  const update = (patch: Partial<typeof settings>) => void briefing.getState().update(patch);
  return (
    <Panel title="Briefings" actions={<Icon name="sunrise" size={16} />}>
      <Switch
        label="Morning briefing"
        description="Your agenda, tasks, new results from Jarvis and the weather."
        checked={settings.morning.enabled}
        onChange={(value) => update({ morning: { ...settings.morning, enabled: value } })}
      />
      <div className="settings-grid">
        <TimeField
          label="Morning at"
          value={settings.morning.time}
          disabled={!settings.morning.enabled}
          onChange={(time) => update({ morning: { ...settings.morning, time } })}
        />
      </div>
      <Switch
        label="Evening wrap-up"
        description="What got done, what is still open and what tomorrow looks like."
        checked={settings.evening.enabled}
        onChange={(value) => update({ evening: { ...settings.evening, enabled: value } })}
      />
      <div className="settings-grid">
        <TimeField
          label="Evening at"
          value={settings.evening.time}
          disabled={!settings.evening.enabled}
          onChange={(time) => update({ evening: { ...settings.evening, time } })}
        />
      </div>
      <Switch
        label="Notify me"
        description="A system notification when a briefing arrives. Respects Pause notifications."
        checked={settings.notify}
        onChange={(value) => update({ notify: value })}
      />
      <Switch
        label="Read briefings aloud"
        description={
          speakMode === "never"
            ? "Replies are set to never be read aloud under Voice, so briefings stay silent too."
            : "Uses your voice settings. Never while you are talking to Jarvis or during quiet hours."
        }
        checked={settings.speak}
        onChange={(value) => update({ speak: value })}
      />
      <Switch
        label="Include the weather"
        description="Uses the location from Widgets, or the one your server detects."
        checked={settings.weather}
        onChange={(value) => update({ weather: value })}
      />
      <Switch
        label="Quiet hours"
        description="Briefings that fall inside wait until quiet hours end, and nothing is spoken or notified in them."
        checked={settings.quiet.enabled}
        onChange={(value) => update({ quiet: { ...settings.quiet, enabled: value } })}
      />
      <div className="settings-grid">
        <TimeField
          label="Quiet from"
          value={settings.quiet.start}
          disabled={!settings.quiet.enabled}
          onChange={(start) => update({ quiet: { ...settings.quiet, start } })}
        />
        <TimeField
          label="Quiet until"
          value={settings.quiet.end}
          disabled={!settings.quiet.enabled}
          onChange={(end) => update({ quiet: { ...settings.quiet, end } })}
        />
      </div>
      <div className="settings-form__actions">
        <Button
          icon={<Icon name="sunrise" size={14} />}
          onClick={() => void briefing.getState().briefNow()}
        >
          Brief me now
        </Button>
      </div>
      {error ? <Note tone="danger">{error}</Note> : null}
    </Panel>
  );
}

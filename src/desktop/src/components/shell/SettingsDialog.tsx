import { Button, Dialog } from "@/components/ui";
import {
  MOTION_PREFERENCES,
  PERFORMANCE_MODES,
  resolvePerformance,
  type MotionPreference,
  type PerformanceMode,
} from "@/lib/platform";
import { useConnection, useConnectionStore, useUi, useUiStore } from "@/state/context";

const PERFORMANCE_LABELS: Record<PerformanceMode, string> = {
  auto: "Auto",
  full: "Full",
  lite: "Lite",
  off: "Off",
};

const MOTION_LABELS: Record<MotionPreference, string> = {
  system: "Follow system",
  reduced: "Reduced",
  full: "Full",
};

export function SettingsDialog() {
  const ui = useUiStore();
  const connection = useConnectionStore();
  const open = useUi((state) => state.settingsOpen);
  const performance = useUi((state) => state.performance);
  const motion = useUi((state) => state.motion);
  const platform = useConnection((state) => state.platform);
  const phase = useConnection((state) => state.phase);
  const resolved = resolvePerformance(performance, platform);
  const close = () => ui.getState().closeSettings();

  return (
    <Dialog open={open} title="Settings" onClose={close}>
      <section className="settings-group">
        <h3 className="settings-group__title">Visual effects</h3>
        <div className="segmented" role="radiogroup" aria-label="Performance mode">
          {PERFORMANCE_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={performance === mode}
              className="segmented__item"
              onClick={() => ui.getState().setPerformance(mode)}
            >
              {PERFORMANCE_LABELS[mode]}
            </button>
          ))}
        </div>
        <p className="settings-group__hint">
          Auto currently uses {resolved}. Lite and Off turn down blur and glow on slower graphics.
        </p>
      </section>
      <section className="settings-group">
        <h3 className="settings-group__title">Motion</h3>
        <div className="segmented" role="radiogroup" aria-label="Motion">
          {MOTION_PREFERENCES.map((preference) => (
            <button
              key={preference}
              type="button"
              role="radio"
              aria-checked={motion === preference}
              className="segmented__item"
              onClick={() => ui.getState().setMotion(preference)}
            >
              {MOTION_LABELS[preference]}
            </button>
          ))}
        </div>
      </section>
      <section className="settings-group">
        <h3 className="settings-group__title">Server</h3>
        <div className="settings-group__row">
          <Button
            variant="secondary"
            size="sm"
            disabled={phase === "disconnected"}
            onClick={() => {
              close();
              void connection.getState().disconnect();
            }}
          >
            Disconnect
          </Button>
          <Button
            variant="danger"
            size="sm"
            onClick={() => {
              close();
              void connection.getState().forget();
            }}
          >
            Forget this server
          </Button>
        </div>
      </section>
    </Dialog>
  );
}

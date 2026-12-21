import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "@/lib/bridge";
import { useConnection, useVoice } from "@/state/context";
import { Icon } from "@/components/ui";
import { ConnectionIndicator } from "./ConnectionIndicator";
import { HaloMark } from "./HaloMark";

function useMaximized(enabled: boolean): boolean {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    if (!enabled || !isTauri()) return;
    const window = getCurrentWindow();
    let active = true;
    const sync = () => {
      window
        .isMaximized()
        .then((value) => {
          if (active) setMaximized(value);
        })
        .catch(() => undefined);
    };
    sync();
    const unlisten = window.onResized(sync);
    return () => {
      active = false;
      unlisten.then((stop) => stop()).catch(() => undefined);
    };
  }, [enabled]);
  return maximized;
}

function MicIndicator() {
  const live = useVoice((state) => state.info?.micLive ?? false);
  if (!live) return null;
  return (
    <span className="titlebar__mic" role="status" title="The microphone is on">
      <span className="titlebar__mic-dot" aria-hidden="true" />
      Mic on
    </span>
  );
}

function WindowControls() {
  const maximized = useMaximized(true);
  const run = (action: "minimize" | "toggleMaximize" | "close") => () => {
    if (!isTauri()) return;
    const window = getCurrentWindow();
    const result =
      action === "minimize"
        ? window.minimize()
        : action === "close"
          ? window.close()
          : window.toggleMaximize();
    result.catch(() => undefined);
  };
  return (
    <div className="window-controls">
      <button type="button" onClick={run("minimize")} aria-label="Minimize">
        <Icon name="minimize" size={14} />
      </button>
      <button
        type="button"
        onClick={run("toggleMaximize")}
        aria-label={maximized ? "Restore" : "Maximize"}
      >
        <Icon name={maximized ? "restore" : "maximize"} size={maximized ? 13 : 12} />
      </button>
      <button
        type="button"
        className="window-controls__close"
        onClick={run("close")}
        aria-label="Close"
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}

export function Titlebar() {
  const platform = useConnection((state) => state.platform);
  return (
    <header className="titlebar" data-platform={platform} data-tauri-drag-region>
      <div className="titlebar__brand" data-tauri-drag-region>
        <HaloMark size={18} />
        <span className="titlebar__name" data-tauri-drag-region>
          Jarvis
        </span>
      </div>
      <div className="titlebar__spacer" data-tauri-drag-region />
      <MicIndicator />
      <ConnectionIndicator />
      {platform === "windows" ? <WindowControls /> : null}
    </header>
  );
}

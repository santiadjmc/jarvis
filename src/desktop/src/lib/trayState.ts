import type { Phase } from "@/state/connectionStore";
import type { CoreState } from "./coreState";
import type { TrayState } from "./desktop";

export function trayStateFor(phase: Phase, core: CoreState): TrayState {
  switch (phase) {
    case "booting":
    case "connecting":
    case "reconnecting":
      return "connecting";
    case "connected":
      break;
    default:
      return "offline";
  }
  switch (core) {
    case "offline":
      return "offline";
    case "approval":
      return "approval";
    case "thinking":
    case "streaming":
    case "tool":
      return "busy";
    default:
      return "idle";
  }
}

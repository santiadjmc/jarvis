import { invoke } from "@tauri-apps/api/core";
import { toBridgeError } from "./bridgeError";

export interface UpdaterStatus {
  enabled: boolean;
  canInstall: boolean;
}

export interface UpdateInfo {
  version: string;
  currentVersion: string;
  notes: string | null;
  date: string | null;
}

export interface UpdaterApi {
  status(): Promise<UpdaterStatus>;
  check(): Promise<UpdateInfo | null>;
  install(): Promise<void>;
}

export const RELEASES_URL = "https://github.com/santiadjmc/jarvis/releases";

export function releaseNotesUrl(version: string | null): string {
  return version ? `${RELEASES_URL}/tag/v${version.replace(/^v/, "")}` : RELEASES_URL;
}

async function call<T>(command: string): Promise<T> {
  try {
    return await invoke<T>(command);
  } catch (error) {
    throw toBridgeError(error);
  }
}

export function createTauriUpdater(): UpdaterApi {
  return {
    status: () => call("updater_status"),
    check: () => call("updater_check"),
    install: () => call("updater_install"),
  };
}

export function createBrowserUpdater(): UpdaterApi {
  return {
    status: async () => ({ enabled: false, canInstall: false }),
    check: async () => null,
    install: async () => undefined,
  };
}

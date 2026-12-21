import { isTauri } from "./bridge";

export interface Notifier {
  send(title: string, body?: string): Promise<boolean>;
}

export function createNotifier(): Notifier {
  return {
    async send(title, body) {
      if (!isTauri()) return false;
      try {
        const { isPermissionGranted, requestPermission, sendNotification } =
          await import("@tauri-apps/plugin-notification");
        let granted = await isPermissionGranted();
        if (!granted) granted = (await requestPermission()) === "granted";
        if (!granted) return false;
        sendNotification({ title, body });
        return true;
      } catch {
        return false;
      }
    },
  };
}

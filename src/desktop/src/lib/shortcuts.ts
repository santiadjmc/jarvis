import type { Platform } from "./platform";

export type ShortcutId =
  "newChat" | "search" | "stop" | "deleteChat" | "presence" | "autonomyAsk" | "send" | "newline";

export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

const LABELS: Record<ShortcutId, { mac: string; other: string }> = {
  newChat: { mac: "⌘N", other: "Ctrl+N" },
  search: { mac: "⌘K", other: "Ctrl+K" },
  stop: { mac: "Esc", other: "Esc" },
  deleteChat: { mac: "⌘⇧⌫", other: "Ctrl+Shift+Backspace" },
  presence: { mac: "⌘⇧P", other: "Ctrl+Shift+P" },
  autonomyAsk: { mac: "⌘⇧A", other: "Ctrl+Shift+A" },
  send: { mac: "Enter", other: "Enter" },
  newline: { mac: "⇧Enter", other: "Shift+Enter" },
};

export function shortcutLabel(id: ShortcutId, platform: Platform): string {
  const entry = LABELS[id];
  return platform === "macos" ? entry.mac : entry.other;
}

export function withShortcut(text: string, id: ShortcutId, platform: Platform): string {
  return `${text} (${shortcutLabel(id, platform)})`;
}

export function matchShortcut(event: KeyLike, platform: Platform): ShortcutId | null {
  const mod =
    platform === "macos" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (event.altKey) return null;
  const key = event.key.toLowerCase();
  if (mod && !event.shiftKey && key === "n") return "newChat";
  if (mod && !event.shiftKey && key === "k") return "search";
  if (mod && event.shiftKey && key === "p") return "presence";
  if (mod && event.shiftKey && key === "a") return "autonomyAsk";
  if (mod && event.shiftKey && (event.key === "Backspace" || event.key === "Delete")) {
    return "deleteChat";
  }
  if (!mod && !event.shiftKey && !event.metaKey && !event.ctrlKey && event.key === "Escape") {
    return "stop";
  }
  return null;
}

import type { Platform } from "./platform";

export interface KeyLike {
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}

const MODIFIER_CODES = new Set([
  "ControlLeft",
  "ControlRight",
  "AltLeft",
  "AltRight",
  "ShiftLeft",
  "ShiftRight",
  "MetaLeft",
  "MetaRight",
  "OSLeft",
  "OSRight",
]);

const NAMED: Record<string, string> = {
  Space: "Space",
  Enter: "Enter",
  NumpadEnter: "Enter",
  Tab: "Tab",
  Backspace: "Backspace",
  Escape: "Escape",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Minus: "Minus",
  Equal: "Equal",
  BracketLeft: "BracketLeft",
  BracketRight: "BracketRight",
  Semicolon: "Semicolon",
  Quote: "Quote",
  Backquote: "Backquote",
  Backslash: "Backslash",
  Comma: "Comma",
  Period: "Period",
  Slash: "Slash",
};

export function keyFromCode(code: string): string | null {
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1];
  const digit = /^Digit([0-9])$/.exec(code);
  if (digit) return digit[1];
  const numpad = /^Numpad([0-9])$/.exec(code);
  if (numpad) return numpad[1];
  const fn = /^F([0-9]{1,2})$/.exec(code);
  if (fn && Number(fn[1]) >= 1 && Number(fn[1]) <= 24) return `F${fn[1]}`;
  return NAMED[code] ?? null;
}

export function isModifierCode(code: string): boolean {
  return MODIFIER_CODES.has(code);
}

export interface Captured {
  accelerator: string | null;
  preview: string;
}

export function captureChord(event: KeyLike): Captured {
  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  if (event.metaKey) parts.push("Super");
  if (isModifierCode(event.code)) return { accelerator: null, preview: parts.join("+") };
  const key = keyFromCode(event.code);
  if (!key) return { accelerator: null, preview: parts.join("+") };
  parts.push(key);
  const accelerator = parts.join("+");
  return { accelerator, preview: accelerator };
}

const MAC_NAMES: Record<string, string> = { Ctrl: "Control", Alt: "Option", Super: "Command" };
const WINDOWS_NAMES: Record<string, string> = { Super: "Win" };

export function displayChord(accelerator: string, platform: Platform): string[] {
  const names = platform === "macos" ? MAC_NAMES : platform === "windows" ? WINDOWS_NAMES : {};
  return accelerator.split("+").map((part) => names[part] ?? part);
}

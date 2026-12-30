import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface ControlStatus {
  killed: boolean;
  since: number | null;
  source: string | null;
  deviceId: string | null;
  auditEntries: number;
}

export interface AuditEntry {
  seq: number;
  ts: number;
  deviceId: string;
  sessionId: string;
  tool: string;
  risk: string;
  outcome: "ok" | "error" | "denied" | "killed";
  durationMs: number;
  args: string;
  summary: string;
  prevHash: string;
  hash: string;
}

export interface AuditCheck {
  ok: boolean;
  checked: number;
  brokenAt: number | null;
  reason: string | null;
}

export interface AuditView {
  entries: AuditEntry[];
  check: AuditCheck;
}

export interface KillHotkey {
  backend: "evdev" | "plugin" | "none";
  accelerator: string;
  registered: boolean;
  message: string | null;
}

export interface ControlApi {
  status(): Promise<ControlStatus>;
  kill(source?: string): Promise<ControlStatus>;
  resume(): Promise<ControlStatus>;
  setDevice(deviceId: string): Promise<void>;
  auditRecent(limit?: number): Promise<AuditView>;
  auditPending(limit?: number): Promise<AuditEntry[]>;
  auditAck(lastSeq: number): Promise<void>;
  hotkey(): Promise<KillHotkey | null>;
  setHotkey(accelerator: string): Promise<KillHotkey>;
  resetHotkey(): Promise<KillHotkey>;
  onChange(handler: (status: ControlStatus) => void): Promise<() => void>;
}

const CHANGED = "jarvis://control";

const IDLE: ControlStatus = {
  killed: false,
  since: null,
  source: null,
  deviceId: null,
  auditEntries: 0,
};

export function createTauriControl(): ControlApi {
  return {
    status: () => invoke<ControlStatus>("control_status"),
    kill: (source) => invoke<ControlStatus>("control_kill", { source: source ?? "ui" }),
    resume: () => invoke<ControlStatus>("control_resume"),
    setDevice: (deviceId) => invoke<void>("control_set_device", { deviceId }),
    auditRecent: (limit) => invoke<AuditView>("control_audit_recent", { limit }),
    auditPending: (limit) => invoke<AuditEntry[]>("control_audit_pending", { limit }),
    auditAck: (lastSeq) => invoke<void>("control_audit_ack", { lastSeq }),
    hotkey: () => invoke<KillHotkey>("control_hotkey_status").catch(() => null),
    setHotkey: (accelerator) => invoke<KillHotkey>("control_hotkey_set", { accelerator }),
    resetHotkey: () => invoke<KillHotkey>("control_hotkey_reset"),
    onChange: (handler) => listen<ControlStatus>(CHANGED, (event) => handler(event.payload)),
  };
}

export function createBrowserControl(): ControlApi {
  return {
    status: async () => IDLE,
    kill: async () => IDLE,
    resume: async () => IDLE,
    setDevice: async () => undefined,
    auditRecent: async () => ({
      entries: [],
      check: { ok: true, checked: 0, brokenAt: null, reason: null },
    }),
    auditPending: async () => [],
    auditAck: async () => undefined,
    hotkey: async () => null,
    setHotkey: async () => {
      throw new Error("The kill shortcut only works in the desktop app.");
    },
    resetHotkey: async () => {
      throw new Error("The kill shortcut only works in the desktop app.");
    },
    onChange: async () => () => undefined,
  };
}

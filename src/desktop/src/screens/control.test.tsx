import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditEntry, ControlApi, ControlStatus } from "@/lib/control";
import type { PcApi, PcSharingStatus } from "@/lib/pc";
import { ControlScreen } from "@/screens/ControlScreen";
import { StoresProvider } from "@/state/StoresProvider";
import { createHarness, type Harness } from "@/test/harness";

let harness: Harness | null = null;

beforeEach(() => {
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn(() => 1),
  );
});

afterEach(() => {
  harness?.stop();
  harness = null;
  vi.unstubAllGlobals();
});

const entry = (seq: number, outcome: AuditEntry["outcome"]): AuditEntry => ({
  seq,
  ts: 1_766_200_000_000 + seq * 1000,
  deviceId: "pc-1",
  sessionId: "",
  tool: seq === 0 ? "pc_media" : "pc_windows",
  risk: seq === 0 ? "R1" : "R2",
  outcome,
  durationMs: 4,
  args: `{"n":${seq}}`,
  summary: outcome === "killed" ? "Stopped by the kill switch" : "ok",
  prevHash: "0".repeat(64),
  hash: "1".repeat(64),
});

async function mount(
  initial: Partial<ControlStatus> = {},
  entries: AuditEntry[] = [],
  capabilities: string[] = [],
  pc: Partial<PcApi> = {},
) {
  let status: ControlStatus = {
    killed: false,
    since: null,
    source: null,
    deviceId: "pc-1",
    auditEntries: entries.length,
    ...initial,
  };
  let listener: ((next: ControlStatus) => void) | null = null;
  const change = (next: Partial<ControlStatus>) => {
    status = { ...status, ...next };
    listener?.(status);
    return status;
  };
  const api: Partial<ControlApi> = {
    status: async () => status,
    kill: vi.fn(async () => change({ killed: true, source: "ui", since: 1 })),
    resume: vi.fn(async () => change({ killed: false, source: null, since: null })),
    onChange: async (handler) => {
      listener = handler;
      return () => undefined;
    },
    auditRecent: async () => ({
      entries,
      check: { ok: true, checked: entries.length, brokenAt: null, reason: null },
    }),
    hotkey: async () => ({
      backend: "evdev",
      accelerator: "Ctrl+Alt+Shift+Escape",
      registered: true,
      message: null,
    }),
    resetHotkey: vi.fn(async () => ({
      backend: "evdev" as const,
      accelerator: "Ctrl+Alt+Shift+Escape",
      registered: true,
      message: null,
    })),
  };
  const h = (harness = await createHarness({
    control: api,
    pc: { capabilities: async () => capabilities, ...pc },
  }));
  render(
    <StoresProvider stores={h.stores}>
      <ControlScreen />
    </StoresProvider>,
  );
  await waitFor(() => expect(h.stores.control.getState().local).not.toBeNull());
  return { h, api };
}

const screenStatus = {
  session: "wayland" as const,
  methods: ["spectacle", "the screenshot portal"],
  windows: "kwin" as const,
  redaction: true,
  sharing: { state: "needs_consent" as const },
  config: { longEdge: 1280, redactApps: ["keepassxc"], sensitiveApps: ["keepassxc", "bitwarden"] },
};

describe("Control Center", () => {
  it("shows the shortcut and that control is on", async () => {
    await mount();
    expect(screen.getByText("Device control on")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("Escape")).toBeInTheDocument());
    expect(screen.getByText("Listening")).toBeInTheDocument();
  });

  it("stops everything from the button and then offers to resume", async () => {
    const { api } = await mount();
    fireEvent.click(screen.getByRole("button", { name: "Stop everything now" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Resume device control" })).toBeInTheDocument(),
    );
    expect(api.kill).toHaveBeenCalled();
    expect(screen.getByText(/cannot act on this computer until you resume/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Resume device control" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Stop everything now" })).toBeInTheDocument(),
    );
  });

  it("opens already stopped when a previous run left it stopped", async () => {
    await mount({ killed: true, source: "hotkey", since: 3 });
    expect(screen.getByText("Stopped")).toBeInTheDocument();
    expect(screen.getByText(/Stopped from the shortcut/)).toBeInTheDocument();
  });

  it("lists recent actions with their outcome and a verified log badge", async () => {
    await mount({}, [entry(1, "killed"), entry(0, "ok")]);
    await waitFor(() => expect(screen.getByText("pc_windows")).toBeInTheDocument());
    expect(screen.getByText("pc_media")).toBeInTheDocument();
    expect(screen.getByText("Stopped by the kill switch", { exact: false })).toBeInTheDocument();
    expect(screen.getByText("Log verified (2)")).toBeInTheDocument();
  });

  it("shows how screenshots work here and saves the blank-out lists", async () => {
    const saveScreenConfig = vi.fn(async (config) => config);
    await mount({}, [], ["pc:screen"], {
      screenStatus: async () => screenStatus,
      saveScreenConfig,
    });
    await waitFor(() => expect(screen.getByText("Screen capture")).toBeInTheDocument());
    expect(screen.getByText(/spectacle, the screenshot portal/)).toBeInTheDocument();
    expect(screen.getByText("KDE Plasma (KWin)")).toBeInTheDocument();
    expect(screen.getByText("Can blank windows")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Apps to blank out"), {
      target: { value: "keepassxc\n Signal, bank " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByText("Saved.")).toBeInTheDocument());
    expect(saveScreenConfig).toHaveBeenCalledWith({
      longEdge: 1280,
      redactApps: ["keepassxc", "Signal", "bank"],
      sensitiveApps: ["keepassxc", "bitwarden"],
    });
  });

  it("walks through granting, losing and forgetting the screen sharing permission", async () => {
    let state: PcSharingStatus = { state: "needs_consent" };
    const grantScreenSharing = vi.fn(async () => {
      state = { state: "ready", grantedAt: 1_766_200_000, uses: 0 };
      return state;
    });
    const forgetScreenSharing = vi.fn(async () => {
      state = { state: "needs_consent" };
    });
    await mount({}, [], ["pc:screen"], {
      screenStatus: async () => ({ ...screenStatus, sharing: state }),
      grantScreenSharing,
      forgetScreenSharing,
    });
    await waitFor(() => expect(screen.getByText("Not allowed yet")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Grant access" }));
    await waitFor(() => expect(screen.getByText("Allowed")).toBeInTheDocument());
    expect(grantScreenSharing).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/renewed on every use/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Forget permission" }));
    await waitFor(() => expect(screen.getByText("Not allowed yet")).toBeInTheDocument());
    expect(forgetScreenSharing).toHaveBeenCalledTimes(1);
  });

  it("offers one clear way back when the permission was lost and shows a declined dialog", async () => {
    const grantScreenSharing = vi.fn(async () => {
      throw new Error("Screen sharing was declined in the permission dialog.");
    });
    await mount({}, [], ["pc:screen"], {
      screenStatus: async () => ({
        ...screenStatus,
        sharing: { state: "revoked", reason: "the desktop no longer accepts the saved permission" },
      }),
      grantScreenSharing,
    });
    await waitFor(() => expect(screen.getByText("Permission lost")).toBeInTheDocument());
    expect(screen.getByText(/stopped working/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Grant access" }));
    await waitFor(() => expect(screen.getByText(/was declined/)).toBeInTheDocument());
    expect(grantScreenSharing).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Grant access" })).toBeEnabled();
  });

  it("lists what Jarvis can do on this computer", async () => {
    await mount({}, [], ["pc:exec", "pc:files", "pc:clipboard", "pc:custom"]);
    await waitFor(() => expect(screen.getByText("Shell commands")).toBeInTheDocument());
    expect(screen.getByText("Files")).toBeInTheDocument();
    expect(screen.getByText(/Deletes go to the Trash/)).toBeInTheDocument();
    expect(screen.getByText("Clipboard")).toBeInTheDocument();
    expect(screen.getByText("pc:custom")).toBeInTheDocument();
  });

  it("says so when computer control is not available", async () => {
    await mount();
    await waitFor(() =>
      expect(screen.getByText(/Computer control is not available/)).toBeInTheDocument(),
    );
  });

  it("explains an empty activity list and an unknown session state", async () => {
    await mount();
    expect(screen.getByText(/Every action Jarvis takes on this computer/)).toBeInTheDocument();
    expect(
      screen.getByText(/Session details appear when the server shares them/),
    ).toBeInTheDocument();
  });

  it("shows this device's sessions and ends one", async () => {
    const { h } = await mount();
    h.emit({
      type: "control_state",
      id: "c1",
      killedAll: false,
      killedDevices: [],
      sessions: [
        {
          id: "s1",
          deviceId: "pc-1",
          scopes: ["pc:*"],
          maxRisk: "R2",
          startedAt: 1,
          expiresAt: Date.now() + 120_000,
          startedBy: "owner_turn",
        },
        {
          id: "s2",
          deviceId: "phone",
          scopes: ["*"],
          maxRisk: "R1",
          startedAt: 1,
          expiresAt: Date.now() + 120_000,
          startedBy: "cli",
        },
      ],
    });
    await waitFor(() => expect(screen.getByText(/pc:\* · up to R2/)).toBeInTheDocument());
    expect(screen.queryByText(/up to R1/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "End" }));
    expect(
      h.fake
        .sentFrames()
        .some((f) => f.type === "control_command" && f.action === "stop" && f.sessionId === "s1"),
    ).toBe(true);
  });

  it("warns when the server has control off for everyone", async () => {
    const { h } = await mount();
    h.emit({ type: "control_state", id: "c1", killedAll: true, killedDevices: [], sessions: [] });
    await waitFor(() =>
      expect(screen.getByText(/switched off for every device/)).toBeInTheDocument(),
    );
  });
});

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "@/App";
import { DEFAULT_PREFS, type PrefsStorage } from "@/lib/prefs";
import { createConnectionStore } from "@/state/connectionStore";
import { createUiStore } from "@/state/uiStore";
import { createFakeBridge } from "@/test/fakeBridge";
import { createFakeDesktop } from "@/test/fakeDesktop";
import { screenReplies, type ScreenFixtures } from "@/test/screenReplies";

async function mount(
  connected: Record<string, unknown> = { autonomy: "ask", admin: true },
  fixtures: ScreenFixtures = {},
) {
  const desktop = createFakeDesktop();
  const fake = createFakeBridge({
    stored: { url: "ws://nas:3000/ws", hasKey: true },
    autoReply: screenReplies(fixtures),
    desktop: desktop.api,
  });
  const storage: PrefsStorage = { load: async () => DEFAULT_PREFS, save: async () => undefined };
  const connection = createConnectionStore(fake.bridge);
  const ui = createUiStore(storage);
  render(<App connection={connection} ui={ui} bridge={fake.bridge} />);
  await waitFor(() => expect(fake.requests).toHaveLength(1));
  act(() => fake.open(connected));
  await screen.findByLabelText("Message");
  return { fake, desktop, ui };
}

const go = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`) }));

const setFrames = (fake: Awaited<ReturnType<typeof mount>>["fake"]) =>
  fake.sentFrames().filter((frame) => frame.type === "config" && frame.action === "set");

const emit = (fake: Awaited<ReturnType<typeof mount>>["fake"], frame: Record<string, unknown>) =>
  act(() => fake.emit({ kind: "text", data: JSON.stringify({ id: "b", ...frame }) }));

async function openSettings() {
  const view = await mount();
  go("Settings");
  const group = await screen.findByRole("radiogroup", { name: "Autonomy level" });
  return { ...view, group };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("autonomy control", () => {
  it("offers Ask, Auto-approve and Full with the current level selected", async () => {
    const { group } = await openSettings();
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((radio) => radio.textContent)).toEqual(["Ask", "Auto-approve", "Full"]);
    expect(within(group).getByRole("radio", { name: "Ask" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.queryByText("Full autonomous mode")).not.toBeInTheDocument();
  });

  it("asks before raising to auto-approve and sends nothing on cancel", async () => {
    const { fake, group } = await openSettings();
    fireEvent.click(within(group).getByRole("radio", { name: "Auto-approve" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/without asking you first/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(setFrames(fake)).toHaveLength(0);
    fireEvent.click(within(group).getByRole("radio", { name: "Auto-approve" }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Turn on" }),
    );
    await waitFor(() =>
      expect(within(group).getByRole("radio", { name: "Auto-approve" })).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );
    expect(setFrames(fake)[0]).toMatchObject({ key: "autonomy", value: "on" });
  });

  it("gives full a stronger confirmation that must be acknowledged", async () => {
    const { fake, group } = await openSettings();
    fireEvent.click(within(group).getByRole("radio", { name: "Full" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/files, secrets and private networks/)).toBeInTheDocument();
    expect(within(dialog).getByText(/prompt injection/)).toBeInTheDocument();
    const confirm = within(dialog).getByRole("button", { name: "Turn on full autonomy" });
    expect(confirm).toBeDisabled();
    fireEvent.click(confirm);
    expect(setFrames(fake)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("checkbox"));
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(within(group).getByRole("radio", { name: "Full" })).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );
    expect(setFrames(fake)[0]).toMatchObject({ key: "autonomy", value: "full" });
  });

  it("lowers instantly with one click and no confirmation", async () => {
    const { fake } = await mount({ autonomy: "full", admin: true }, { autonomy: "full" });
    go("Settings");
    const group = await screen.findByRole("radiogroup", { name: "Autonomy level" });
    fireEvent.click(within(group).getByRole("radio", { name: "Ask" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(within(group).getByRole("radio", { name: "Ask" })).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );
    expect(setFrames(fake)[0]).toMatchObject({ key: "autonomy", value: "ask" });
  });

  it("follows a level change announced by the server", async () => {
    const { fake, group } = await openSettings();
    emit(fake, { type: "config_response", key: "autonomy", value: "full" });
    expect(within(group).getByRole("radio", { name: "Full" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    emit(fake, { type: "config_response", key: "autonomy", value: "on" });
    expect(within(group).getByRole("radio", { name: "Auto-approve" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("is read only for a key that is not an admin key", async () => {
    const { fake } = await mount({ autonomy: "on", admin: false }, { autonomy: "on" });
    go("Settings");
    const group = await screen.findByRole("radiogroup", { name: "Autonomy level" });
    expect(within(group).getByRole("radio", { name: "Full" })).toBeDisabled();
    expect(within(group).getByRole("radio", { name: "Auto-approve" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByText(/can see the level but not raise it/)).toBeInTheDocument();
    fireEvent.click(within(group).getByRole("radio", { name: "Full" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(setFrames(fake)).toHaveLength(0);
  });

  it("shows a refusal from the server", async () => {
    const { fake, group } = await openSettings();
    const original = fake.bridge.sendText;
    fake.bridge.sendText = async (text) => {
      const frame = JSON.parse(text) as { id: string; type: string; action?: string };
      if (frame.type === "config" && frame.action === "set") {
        emit(fake, {
          type: "error",
          code: "PERMISSION_DENIED",
          message: "no",
          requestId: frame.id,
        });
        return;
      }
      return original(text);
    };
    fireEvent.click(within(group).getByRole("radio", { name: "Auto-approve" }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Turn on" }),
    );
    expect(await screen.findByText("This key is not allowed to do that.")).toBeInTheDocument();
  });
});

describe("autonomy everywhere", () => {
  it("shows the level on Presence and lowers from there", async () => {
    const { fake } = await mount({ autonomy: "full", admin: true }, { autonomy: "full" });
    go("Presence");
    const badge = await screen.findByRole("button", { name: /Autonomy: Full autonomy/ });
    expect(badge).toHaveTextContent("Full autonomy");
    fireEvent.click(badge);
    await waitFor(() => expect(screen.getByRole("status", { name: "Autonomy: Asks first" })));
    expect(setFrames(fake)[0]).toMatchObject({ key: "autonomy", value: "ask" });
  });

  it("tells the tray which level is active and clears it on disconnect", async () => {
    const { fake, desktop } = await mount({ autonomy: "ask", admin: true });
    await waitFor(() => expect(desktop.trayAutonomy.at(-1)).toBe("ask"));
    emit(fake, { type: "config_response", key: "autonomy", value: "full" });
    await waitFor(() => expect(desktop.trayAutonomy.at(-1)).toBe("full"));
    emit(fake, { type: "config_response", key: "autonomy", value: "on" });
    await waitFor(() => expect(desktop.trayAutonomy.at(-1)).toBe("on"));
    act(() => fake.emitStatus({ state: "reconnecting", willReconnect: true }));
    await waitFor(() => expect(desktop.trayAutonomy.at(-1)).toBeNull());
  });

  it("goes back to Ask from the tray action", async () => {
    const { fake, desktop } = await mount({ autonomy: "full", admin: true }, { autonomy: "full" });
    await waitFor(() => expect(desktop.trayAutonomy.at(-1)).toBe("full"));
    act(() => desktop.emitAutonomyLower());
    await waitFor(() => expect(setFrames(fake)).toHaveLength(1));
    expect(setFrames(fake)[0]).toMatchObject({ key: "autonomy", value: "ask" });
    await waitFor(() => expect(desktop.trayAutonomy.at(-1)).toBe("ask"));
    act(() => desktop.emitAutonomyLower());
    expect(setFrames(fake)).toHaveLength(1);
  });

  it("goes back to Ask from the keyboard shortcut", async () => {
    const { fake } = await mount({ autonomy: "on", admin: true }, { autonomy: "on" });
    fireEvent.keyDown(window, { key: "A", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(setFrames(fake)).toHaveLength(1));
    expect(setFrames(fake)[0]).toMatchObject({ key: "autonomy", value: "ask" });
  });
});

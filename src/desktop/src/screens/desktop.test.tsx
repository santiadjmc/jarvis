import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopSection } from "@/screens/DesktopSection";
import { StoresProvider } from "@/state/StoresProvider";
import { createFakeDesktop, hotkeyStatus, type FakeDesktopOptions } from "@/test/fakeDesktop";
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

async function mount(options: FakeDesktopOptions = {}) {
  const fake = createFakeDesktop(options);
  const h = (harness = await createHarness({ desktop: fake.api }));
  render(
    <StoresProvider stores={h.stores}>
      <DesktopSection />
    </StoresProvider>,
  );
  await waitFor(() => expect(h.stores.desktop.getState().loaded).toBe(true));
  return { fake, h };
}

const pressCombo = (init: KeyboardEventInit) =>
  fireEvent.keyDown(screen.getByRole("button", { name: "Press the new shortcut" }), init);

describe("summon and tray settings", () => {
  it("shows the current shortcut and how it is delivered", async () => {
    await mount();
    const keys = screen.getByText("Summon shortcut").parentElement!;
    expect(within(keys).getByText("Ctrl")).toBeInTheDocument();
    expect(within(keys).getByText("Alt")).toBeInTheDocument();
    expect(within(keys).getByText("Space")).toBeInTheDocument();
    expect(screen.getByText(/Listening on your input devices/)).toBeInTheDocument();
  });

  it("rebinds to a new combination", async () => {
    const { fake } = await mount();
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    pressCombo({ code: "KeyJ", ctrlKey: true, altKey: true });
    await waitFor(() => expect(fake.api.validateHotkey).toHaveBeenCalledWith("Ctrl+Alt+J"));
    const save = screen.getByRole("button", { name: "Save" });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    await waitFor(() => expect(fake.api.setHotkey).toHaveBeenCalledWith("Ctrl+Alt+J"));
    expect(await screen.findByText("Shortcut saved.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
  });

  it("blocks a combination the system owns and says why", async () => {
    const { fake } = await mount({
      validate: (accelerator) => ({
        canonical: accelerator,
        error: null,
        conflict: { severity: "blocked", reason: "Alt+Tab switches windows." },
      }),
    });
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    pressCombo({ code: "Tab", altKey: true });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Cannot use Alt+Tab. Alt+Tab switches windows.",
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(fake.api.setHotkey).not.toHaveBeenCalled();
  });

  it("warns about a likely clash but still allows it", async () => {
    await mount({
      validate: (accelerator) => ({
        canonical: accelerator,
        error: null,
        conflict: { severity: "warning", reason: "Ctrl+Space is used for completion." },
      }),
    });
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    pressCombo({ code: "Space", ctrlKey: true });
    expect(await screen.findByText(/Heads up: Ctrl\+Space is used/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("asks for a modifier when the key is pressed alone", async () => {
    await mount({
      validate: () => ({
        canonical: null,
        error: "add Ctrl, Alt or Super so typing is not affected",
        conflict: null,
      }),
    });
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    pressCombo({ code: "KeyA" });
    expect(await screen.findByRole("alert")).toHaveTextContent("add Ctrl, Alt or Super");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("shows why the system refused a shortcut another app holds", async () => {
    await mount({
      rebindError: { code: "hotkey_in_use", message: "Ctrl+Alt+J is taken by another app." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    pressCombo({ code: "KeyJ", ctrlKey: true, altKey: true });
    const save = screen.getByRole("button", { name: "Save" });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    expect(await screen.findByRole("alert")).toHaveTextContent("taken by another app");
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
  });

  it("cancels capture with Escape", async () => {
    await mount();
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    pressCombo({ code: "Escape", key: "Escape" });
    expect(
      screen.queryByRole("button", { name: "Press the new shortcut" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Change" })).toBeInTheDocument();
  });

  it("resets to the default shortcut", async () => {
    const { fake } = await mount({ settings: { hotkey: "Ctrl+Alt+J" } });
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(fake.api.resetHotkey).toHaveBeenCalled());
    expect(await screen.findByText("Shortcut saved.")).toBeInTheDocument();
  });

  it("gives the exact fix when input devices cannot be read", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await mount({
      status: hotkeyStatus({
        backend: "plugin",
        session: "x11",
        access: "denied",
        guidance: {
          summary: "Jarvis cannot read /dev/input, so the shortcut uses the X11 fallback.",
          steps: ["Run these commands once in a terminal.", "Log out and back in."],
          commands: ['sudo usermod -aG input "$USER"'],
        },
      }),
    });
    expect(screen.getByText("Using the X11 fallback.")).toBeInTheDocument();
    const guide = screen.getByRole("group", { name: "Allow reading input devices" });
    expect(guide).toHaveTextContent("cannot read /dev/input");
    expect(guide).toHaveTextContent('sudo usermod -aG input "$USER"');
    fireEvent.click(within(guide).getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('sudo usermod -aG input "$USER"'));
  });

  it("explains an unavailable shortcut and disables rebinding", async () => {
    await mount({
      status: hotkeyStatus({
        backend: "none",
        registered: false,
        access: "denied",
        message: "The global shortcut is off because this session cannot deliver it.",
      }),
    });
    expect(screen.getByText("Not available in this session.")).toBeInTheDocument();
    expect(screen.getByText(/shortcut is off/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Change" })).toBeDisabled();
  });

  it("saves the tray and startup options", async () => {
    const { fake } = await mount();
    fireEvent.click(screen.getByRole("switch", { name: "Hide the overlay when I click away" }));
    await waitFor(() =>
      expect(fake.api.setSettings).toHaveBeenCalledWith({ overlayBlurHide: false }),
    );
    fireEvent.click(
      screen.getByRole("switch", { name: "Keep running in the tray when I close the window" }),
    );
    await waitFor(() => expect(fake.api.setSettings).toHaveBeenCalledWith({ closeToTray: true }));
    fireEvent.click(screen.getByRole("switch", { name: "Start minimized" }));
    await waitFor(() =>
      expect(fake.api.setSettings).toHaveBeenCalledWith({ startMinimized: true }),
    );
    fireEvent.click(screen.getByRole("switch", { name: "Launch at login" }));
    await waitFor(() => expect(fake.api.setAutostart).toHaveBeenCalledWith(true));
    fireEvent.click(screen.getByRole("switch", { name: "Pause notifications" }));
    await waitFor(() =>
      expect(fake.api.setSettings).toHaveBeenCalledWith({ notificationsPaused: true }),
    );
  });

  it("disables the tray options when there is no tray", async () => {
    await mount({ trayAvailable: false, settings: { closeToTray: true } });
    const close = screen.getByRole("switch", {
      name: "Keep running in the tray when I close the window",
    });
    expect(close).toBeDisabled();
    expect(close).not.toBeChecked();
    expect(screen.getByRole("switch", { name: "Start minimized" })).toBeDisabled();
    expect(screen.getAllByText(/Needs a system tray/).length).toBe(2);
  });

  it("silences system notifications while paused and resumes after", async () => {
    const { fake, h } = await mount();
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const entry = (id: string) => ({
      id,
      title: "Morning brief",
      firedAt: 1_766_200_000_000,
      status: "ok",
      content: "Three meetings today.",
    });
    act(() =>
      fake.emitSettings({ ...h.stores.desktop.getState().settings, notificationsPaused: true }),
    );
    act(() => h.emit({ type: "proactive_message", message: entry("p1") }));
    expect(h.notifications).toHaveLength(0);
    act(() =>
      fake.emitSettings({ ...h.stores.desktop.getState().settings, notificationsPaused: false }),
    );
    act(() => h.emit({ type: "proactive_message", message: entry("p2") }));
    expect(h.notifications).toHaveLength(1);
    vi.restoreAllMocks();
  });
});

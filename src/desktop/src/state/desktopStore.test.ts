import { describe, expect, it } from "vitest";
import { createFakeDesktop } from "@/test/fakeDesktop";
import { createDesktopStore } from "./desktopStore";

describe("desktop store", () => {
  it("loads settings, tray availability and the hotkey status", async () => {
    const fake = createFakeDesktop({ settings: { closeToTray: true }, trayAvailable: false });
    const store = createDesktopStore(fake.api);
    await store.getState().load();
    const state = store.getState();
    expect(state.loaded).toBe(true);
    expect(state.settings.closeToTray).toBe(true);
    expect(state.trayAvailable).toBe(false);
    expect(state.hotkey?.backend).toBe("evdev");
  });

  it("applies a change right away and keeps what the app confirms", async () => {
    const fake = createFakeDesktop();
    const store = createDesktopStore(fake.api);
    const pending = store.getState().update({ overlayBlurHide: false });
    expect(store.getState().settings.overlayBlurHide).toBe(false);
    await pending;
    expect(fake.api.setSettings).toHaveBeenCalledWith({ overlayBlurHide: false });
    expect(store.getState().settings.overlayBlurHide).toBe(false);
  });

  it("rolls a change back when it cannot be saved", async () => {
    const fake = createFakeDesktop();
    fake.api.setSettings = async () => {
      throw { code: "store_failed", message: "disk full" };
    };
    const store = createDesktopStore(fake.api);
    await store.getState().update({ closeToTray: true });
    expect(store.getState().settings.closeToTray).toBe(false);
    expect(store.getState().error).toBe("disk full");
  });

  it("toggles launch at login", async () => {
    const fake = createFakeDesktop();
    const store = createDesktopStore(fake.api);
    await store.getState().setAutostart(true);
    expect(store.getState().autostart).toBe(true);
    expect(fake.api.setAutostart).toHaveBeenCalledWith(true);
  });

  it("rebinds the hotkey and reports the new accelerator", async () => {
    const fake = createFakeDesktop();
    const store = createDesktopStore(fake.api);
    await store.getState().load();
    const outcome = await store.getState().rebind("Ctrl+Alt+J");
    expect(outcome).toEqual({ ok: true, message: null });
    expect(store.getState().settings.hotkey).toBe("Ctrl+Alt+J");
    expect(store.getState().hotkey?.accelerator).toBe("Ctrl+Alt+J");
  });

  it("returns the reason when a shortcut is taken and keeps the old one", async () => {
    const fake = createFakeDesktop({
      rebindError: { code: "hotkey_in_use", message: "Ctrl+Alt+J is taken by another app." },
    });
    const store = createDesktopStore(fake.api);
    await store.getState().load();
    const outcome = await store.getState().rebind("Ctrl+Alt+J");
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toBe("Ctrl+Alt+J is taken by another app.");
    expect(store.getState().settings.hotkey).toBe("Ctrl+Alt+Space");
  });

  it("goes back to the default shortcut", async () => {
    const fake = createFakeDesktop({ settings: { hotkey: "Ctrl+Alt+J" } });
    const store = createDesktopStore(fake.api);
    await store.getState().load();
    await store.getState().resetHotkey();
    expect(store.getState().settings.hotkey).toBe("Ctrl+Alt+Space");
  });

  it("follows settings changed from the tray and stops listening when stopped", async () => {
    const fake = createFakeDesktop();
    const store = createDesktopStore(fake.api);
    const stop = store.getState().start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fake.emitSettings({ ...store.getState().settings, notificationsPaused: true });
    expect(store.getState().settings.notificationsPaused).toBe(true);
    stop();
    fake.emitSettings({ ...store.getState().settings, notificationsPaused: false });
    expect(store.getState().settings.notificationsPaused).toBe(true);
  });
});

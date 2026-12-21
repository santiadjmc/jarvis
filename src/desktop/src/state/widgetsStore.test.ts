import { describe, expect, it } from "vitest";
import { createFakeWidgets } from "@/test/fakeAmbient";
import { createWidgetsStore } from "./widgetsStore";
import { DEFAULT_WIDGET_SETTINGS } from "@/lib/widgets";

describe("widgets store", () => {
  it("loads the saved settings", async () => {
    const fake = createFakeWidgets({ settings: { enabled: true, anchor: "bottom-left" } });
    const store = createWidgetsStore(fake.api);
    await store.getState().load();
    expect(store.getState().settings).toMatchObject({ enabled: true, anchor: "bottom-left" });
    expect(store.getState().loaded).toBe(true);
  });

  it("persists a change and keeps what the native side sanitised", async () => {
    const fake = createFakeWidgets();
    const store = createWidgetsStore(fake.api);
    await store.getState().update({ opacity: 9, anchor: "top-left" });
    expect(fake.api.set).toHaveBeenCalledWith(expect.objectContaining({ opacity: 1 }));
    expect(fake.settings()).toMatchObject({ opacity: 1, anchor: "top-left" });
    expect(store.getState().settings.opacity).toBe(1);
  });

  it("shows a change at once and rolls it back when it cannot be saved", async () => {
    const fake = createFakeWidgets({ setError: { code: "x", message: "Disk is read-only." } });
    const store = createWidgetsStore(fake.api);
    const pending = store.getState().update({ enabled: true });
    expect(store.getState().settings.enabled).toBe(true);
    await pending;
    expect(store.getState().settings.enabled).toBe(false);
    expect(store.getState().error).toBe("Disk is read-only.");
  });

  it("turns single widgets on and off without touching the rest", async () => {
    const fake = createFakeWidgets();
    const store = createWidgetsStore(fake.api);
    await store.getState().toggleItem("weather", true);
    expect(store.getState().settings.items).toEqual([
      "next",
      "status",
      "voice",
      "proactive",
      "weather",
    ]);
    await store.getState().toggleItem("status", false);
    expect(store.getState().settings.items).toEqual(["next", "voice", "proactive", "weather"]);
    expect(fake.settings().items).toEqual(["next", "voice", "proactive", "weather"]);
  });

  it("follows changes made elsewhere, like the tray menu", async () => {
    const fake = createFakeWidgets();
    const store = createWidgetsStore(fake.api);
    const stop = store.getState().start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    fake.emitChanged({ ...DEFAULT_WIDGET_SETTINGS, enabled: true, clickThrough: true });
    expect(store.getState().settings).toMatchObject({ enabled: true, clickThrough: true });
    stop();
    fake.emitChanged({ ...DEFAULT_WIDGET_SETTINGS, enabled: false });
    expect(store.getState().settings.enabled).toBe(true);
  });

  it("restores the latest feed on start and follows new ones", async () => {
    const entry = {
      id: "p1",
      title: "Brief",
      content: "Hello",
      firedAt: 1,
      status: "ok" as const,
    };
    const fake = createFakeWidgets({ feed: { proactive: entry, unread: 2 } });
    const store = createWidgetsStore(fake.api);
    store.getState().start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.getState().feed).toEqual({ proactive: entry, unread: 2 });
    fake.emitFeed({ proactive: entry, unread: 0 });
    expect(store.getState().feed.unread).toBe(0);
  });

  it("publishes a feed to the other windows", () => {
    const fake = createFakeWidgets();
    const store = createWidgetsStore(fake.api);
    store.getState().publishFeed({ proactive: null, unread: 3 });
    expect(fake.api.publishFeed).toHaveBeenCalledWith({ proactive: null, unread: 3 });
    expect(store.getState().feed.unread).toBe(3);
  });

  it("lists the monitors for the position picker", async () => {
    const monitors = [{ key: "a|0,0|1x1", name: "DP-1", primary: true, width: 1920, height: 1080 }];
    const store = createWidgetsStore(createFakeWidgets({ monitors }).api);
    await store.getState().refreshMonitors();
    expect(store.getState().monitors).toEqual(monitors);
  });
});

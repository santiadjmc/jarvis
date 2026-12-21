import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BriefingCard } from "@/components/briefing/BriefingCard";
import { WidgetStrip } from "@/components/widgets/WidgetStrip";
import { BriefingsSection } from "@/screens/BriefingsSection";
import { HomeScreen } from "@/screens/HomeScreen";
import { WidgetsSection } from "@/screens/WidgetsSection";
import { StoresProvider } from "@/state/StoresProvider";
import { WidgetsApp, WidgetsView } from "@/widgets/WidgetsApp";
import type { BriefingCard as Card } from "@/lib/briefing";
import { createFakeBriefing, createFakeWidgets } from "@/test/fakeAmbient";
import { createFakeBridge } from "@/test/fakeBridge";
import { createFakeDesktop } from "@/test/fakeDesktop";
import { createFakeVoice, voiceState } from "@/test/fakeVoice";
import { createConnectionStore } from "@/state/connectionStore";
import { createUiStore } from "@/state/uiStore";
import { DEFAULT_PREFS } from "@/lib/prefs";
import { createHarness, defaultReplies, type Harness } from "@/test/harness";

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

const CARD: Card = {
  id: "card-1",
  kind: "morning",
  title: "Good morning",
  headline: "2 events, 1 task",
  createdAt: new Date(2026, 11, 21, 8, 0).getTime(),
  sections: [
    {
      id: "agenda",
      title: "Today",
      items: [{ text: "9:15 AM · Dentist", detail: "Room 4" }],
    },
    {
      id: "tasks",
      title: "Tasks",
      items: [{ text: "Backup", detail: "disk full", tone: "warning" }],
    },
  ],
  spoken: "Good morning.",
};

async function mount(
  node: React.ReactNode,
  options: {
    widgets?: Parameters<typeof createFakeWidgets>[0];
    briefing?: Parameters<typeof createFakeBriefing>[0];
    voiceState?: ReturnType<typeof voiceState>;
  } = {},
) {
  const widgets = createFakeWidgets(options.widgets);
  const briefing = createFakeBriefing(options.briefing);
  const voice = createFakeVoice({ state: options.voiceState ?? null });
  const h = (harness = await createHarness({
    widgets: widgets.api,
    briefing: briefing.api,
    voice: voice.api,
    autoReply: (frame) => {
      if (frame.type === "agenda_get") {
        const start = Date.now() + 25 * 60_000;
        return [
          {
            type: "agenda_response",
            id: "a",
            requestId: frame.id,
            tasks: [],
            events: [
              { id: "e1", title: "Design review", location: null, startAt: start, endAt: null },
            ],
          },
        ];
      }
      return defaultReplies(frame);
    },
  }));
  await h.stores.widgets.getState().load();
  await h.stores.briefing.getState().load();
  render(<StoresProvider stores={h.stores}>{node}</StoresProvider>);
  return { h, widgets, briefing, voice };
}

describe("widget settings", () => {
  it("turns the window on and remembers it", async () => {
    const { widgets } = await mount(<WidgetsSection />);
    fireEvent.click(screen.getByRole("switch", { name: "Show the widget window" }));
    await waitFor(() => expect(widgets.settings().enabled).toBe(true));
    fireEvent.click(screen.getByRole("switch", { name: "Open it when Jarvis starts" }));
    await waitFor(() => expect(widgets.settings().startWithApp).toBe(true));
  });

  it("chooses which widgets to show", async () => {
    const { widgets } = await mount(<WidgetsSection />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Weather" }));
    await waitFor(() => expect(widgets.settings().items).toContain("weather"));
    fireEvent.click(screen.getByRole("checkbox", { name: "Status" }));
    await waitFor(() => expect(widgets.settings().items).not.toContain("status"));
  });

  it("picks a position, a display and an opacity", async () => {
    const monitors = [
      { key: "DP-1|0,0|1920x1080", name: "DP-1", primary: true, width: 1920, height: 1080 },
      { key: "HDMI-1|1920,0|2560x1440", name: "HDMI-1", primary: false, width: 2560, height: 1440 },
    ];
    const { widgets } = await mount(<WidgetsSection />, { widgets: { monitors } });
    fireEvent.change(screen.getByLabelText("Position"), { target: { value: "bottom-left" } });
    await waitFor(() => expect(widgets.settings().anchor).toBe("bottom-left"));
    const display = screen.getByLabelText("Display");
    expect(within(display).getAllByRole("option")).toHaveLength(3);
    fireEvent.change(display, { target: { value: monitors[1].key } });
    await waitFor(() => expect(widgets.settings().monitor).toBe(monitors[1].key));
    fireEvent.change(screen.getByLabelText(/Opacity/), { target: { value: "55" } });
    await waitFor(() => expect(widgets.settings().opacity).toBe(0.55));
  });

  it("sets click-through, stay on top and the weather place", async () => {
    const { widgets } = await mount(<WidgetsSection />);
    fireEvent.click(screen.getByRole("switch", { name: "Let clicks go through it" }));
    await waitFor(() => expect(widgets.settings().clickThrough).toBe(true));
    fireEvent.click(screen.getByRole("switch", { name: "Keep it above other windows" }));
    await waitFor(() => expect(widgets.settings().alwaysOnTop).toBe(false));
    const place = screen.getByLabelText("Weather location");
    fireEvent.change(place, { target: { value: " Lisbon " } });
    fireEvent.keyDown(place, { key: "Enter" });
    await waitFor(() => expect(widgets.settings().weatherLocation).toBe("Lisbon"));
  });
});

describe("briefing settings", () => {
  it("sets the times and switches", async () => {
    const { briefing } = await mount(<BriefingsSection />);
    fireEvent.click(screen.getByRole("switch", { name: "Morning briefing" }));
    await waitFor(() => expect(briefing.settings().morning.enabled).toBe(true));
    fireEvent.change(screen.getByLabelText("Morning at"), { target: { value: "06:45" } });
    await waitFor(() => expect(briefing.settings().morning.time).toBe("06:45"));
    fireEvent.click(screen.getByRole("switch", { name: "Evening wrap-up" }));
    await waitFor(() => expect(briefing.settings().evening.enabled).toBe(true));
    fireEvent.click(screen.getByRole("switch", { name: "Read briefings aloud" }));
    await waitFor(() => expect(briefing.settings().speak).toBe(true));
    fireEvent.click(screen.getByRole("switch", { name: "Notify me" }));
    await waitFor(() => expect(briefing.settings().notify).toBe(false));
  });

  it("sets quiet hours", async () => {
    const { briefing } = await mount(<BriefingsSection />);
    fireEvent.change(screen.getByLabelText("Quiet from"), { target: { value: "23:30" } });
    await waitFor(() => expect(briefing.settings().quiet.start).toBe("23:30"));
    fireEvent.change(screen.getByLabelText("Quiet until"), { target: { value: "06:15" } });
    await waitFor(() => expect(briefing.settings().quiet.end).toBe("06:15"));
    fireEvent.click(screen.getByRole("switch", { name: "Quiet hours" }));
    await waitFor(() => expect(briefing.settings().quiet.enabled).toBe(false));
    expect(screen.getByLabelText("Quiet from")).toBeDisabled();
  });

  it("disables a time field until its briefing is on", async () => {
    await mount(<BriefingsSection />);
    expect(screen.getByLabelText("Morning at")).toBeDisabled();
    expect(screen.getByLabelText("Evening at")).toBeDisabled();
  });

  it("explains why nothing is spoken when replies are set to never", async () => {
    harness?.stop();
    const voice = createFakeVoice({ settings: { speakMode: "never" } });
    const h = (harness = await createHarness({ voice: voice.api }));
    await h.stores.voice.getState().load();
    render(
      <StoresProvider stores={h.stores}>
        <BriefingsSection />
      </StoresProvider>,
    );
    expect(await screen.findByText(/never be read aloud under Voice/)).toBeInTheDocument();
  });

  it("asks for a briefing right now", async () => {
    const { briefing } = await mount(<BriefingsSection />);
    fireEvent.click(screen.getByRole("button", { name: "Brief me now" }));
    await waitFor(() => expect(briefing.api.now).toHaveBeenCalled());
  });
});

describe("briefing card", () => {
  it("shows the sections and nothing when there is no briefing", async () => {
    const { briefing } = await mount(<BriefingCard />);
    expect(screen.queryByRole("region", { name: "Good morning" })).not.toBeInTheDocument();
    act(() => briefing.emitCard(CARD));
    const card = await screen.findByRole("region", { name: "Good morning" });
    expect(within(card).getByText("2 events, 1 task")).toBeInTheDocument();
    expect(within(card).getByText("9:15 AM · Dentist")).toBeInTheDocument();
    expect(within(card).getByText("disk full")).toBeInTheDocument();
  });

  it("snoozes and dismisses", async () => {
    const { briefing } = await mount(<BriefingCard />);
    act(() => briefing.emitCard(CARD));
    fireEvent.click(await screen.findByRole("button", { name: "Snooze 15 min" }));
    await waitFor(() => expect(briefing.snoozed).toEqual([{ id: "card-1", minutes: 15 }]));
    expect(screen.queryByRole("region", { name: "Good morning" })).not.toBeInTheDocument();
    act(() => briefing.emitCard(CARD));
    fireEvent.click(await screen.findByRole("button", { name: "Snooze 1 hour" }));
    await waitFor(() => expect(briefing.snoozed).toHaveLength(2));
    act(() => briefing.emitCard(CARD));
    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(briefing.dismissed).toEqual(["card-1"]));
  });

  it("is a short summary in the compact form", async () => {
    const { briefing } = await mount(<BriefingCard compact />);
    act(() => briefing.emitCard(CARD));
    const card = await screen.findByRole("region", { name: "Good morning" });
    expect(within(card).getByText("2 events, 1 task")).toBeInTheDocument();
    expect(within(card).queryByText("9:15 AM · Dentist")).not.toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
  });
});

describe("widget strip", () => {
  it("shows the chosen widgets in order", async () => {
    await mount(<WidgetStrip />, { widgets: { settings: { items: ["voice", "status"] } } });
    const tiles = screen.getAllByRole("region").map((tile) => tile.getAttribute("aria-label"));
    expect(tiles).toEqual(["Voice", "Status"]);
  });

  it("is hidden when switched off or empty", async () => {
    await mount(<WidgetStrip />, { widgets: { settings: { strip: false } } });
    expect(screen.queryByLabelText("Widgets")).not.toBeInTheDocument();
  });

  it("is hidden when no widget is chosen", async () => {
    await mount(<WidgetStrip />, { widgets: { settings: { items: [] } } });
    expect(screen.queryByLabelText("Widgets")).not.toBeInTheDocument();
  });

  it("shows the autonomy level the server reports", async () => {
    const { h } = await mount(<WidgetStrip />, { widgets: { settings: { items: ["status"] } } });
    const status = screen.getByRole("region", { name: "Status" });
    act(() => h.emit({ type: "config_response", key: "autonomy", value: "full" }));
    expect(within(status).getByText("Full autonomous")).toBeInTheDocument();
    act(() => h.emit({ type: "config_response", key: "autonomy", value: "on" }));
    expect(within(status).getByText("Autonomous")).toBeInTheDocument();
    act(() => h.emit({ type: "config_response", key: "autonomy", value: "ask" }));
    expect(within(status).getByText("Asks first")).toBeInTheDocument();
  });

  it("shows the next event and a read-only status", async () => {
    await mount(<WidgetStrip />, { widgets: { settings: { items: ["next", "status"] } } });
    expect(await screen.findByText("Design review")).toBeInTheDocument();
    expect(screen.getByText(/in (24|25) min/)).toBeInTheDocument();
    const status = screen.getByRole("region", { name: "Status" });
    expect(within(status).getByText("Online")).toBeInTheDocument();
    expect(within(status).getByText("fake-fast")).toBeInTheDocument();
    expect(within(status).getByText("None running")).toBeInTheDocument();
    expect(within(status).getByText("Unknown")).toBeInTheDocument();
    expect(within(status).queryByRole("button")).not.toBeInTheDocument();
    expect(within(status).queryByRole("switch")).not.toBeInTheDocument();
  });

  it("shows the voice state as it changes", async () => {
    const { h } = await mount(<WidgetStrip />, {
      widgets: { settings: { items: ["voice"] } },
      voiceState: voiceState({ phase: "off" }),
    });
    expect(await screen.findByText("Ready")).toBeInTheDocument();
    act(() => h.stores.voice.setState({ info: voiceState({ phase: "listening", micLive: true }) }));
    expect(screen.getByText("Listening")).toBeInTheDocument();
    expect(screen.getByText(/Microphone on/)).toBeInTheDocument();
    act(() => h.stores.voice.setState({ info: voiceState({ phase: "speaking" }) }));
    expect(screen.getByText("Speaking")).toBeInTheDocument();
  });

  it("shows the latest message from Jarvis and whether it is new", async () => {
    const { widgets } = await mount(<WidgetStrip />, {
      widgets: { settings: { items: ["proactive"] } },
    });
    expect(screen.getByText("Nothing from Jarvis yet.")).toBeInTheDocument();
    act(() =>
      widgets.emitFeed({
        proactive: {
          id: "p",
          title: "Morning brief",
          content: "Three meetings today.",
          firedAt: Date.now(),
          status: "ok",
        },
        unread: 1,
      }),
    );
    expect(await screen.findByText("Morning brief")).toBeInTheDocument();
    expect(screen.getByText("New")).toBeInTheDocument();
    expect(screen.getByText("Three meetings today.")).toBeInTheDocument();
  });

  it("shows the weather the server reports", async () => {
    harness?.stop();
    const widgets = createFakeWidgets({
      settings: { items: ["weather"], weatherLocation: "Berlin" },
    });
    const h = (harness = await createHarness({
      widgets: widgets.api,
      autoReply: (frame) =>
        frame.type === "weather_get"
          ? [
              {
                type: "weather_response",
                id: "w",
                requestId: frame.id,
                location: "Berlin, Germany",
                tempC: 7,
                feelsLikeC: 4,
                humidityPercent: 80,
                windKmph: 12,
                description: "Light rain",
              },
            ]
          : defaultReplies(frame),
    }));
    await h.stores.widgets.getState().load();
    render(
      <StoresProvider stores={h.stores}>
        <WidgetStrip />
      </StoresProvider>,
    );
    expect(await screen.findByText("7°C")).toBeInTheDocument();
    expect(screen.getByText(/Berlin, Germany/)).toBeInTheDocument();
  });

  it("says plainly when the server cannot share weather", async () => {
    harness?.stop();
    const widgets = createFakeWidgets({ settings: { items: ["weather"] } });
    const h = (harness = await createHarness({
      widgets: widgets.api,
      autoReply: (frame) =>
        frame.type === "weather_get"
          ? [
              {
                type: "error",
                id: "w",
                requestId: frame.id,
                code: "UNKNOWN_TYPE",
                message: "Unknown message type",
              },
            ]
          : defaultReplies(frame),
    }));
    await h.stores.widgets.getState().load();
    render(
      <StoresProvider stores={h.stores}>
        <WidgetStrip />
      </StoresProvider>,
    );
    expect(await screen.findByText(/cannot share weather yet/)).toBeInTheDocument();
  });

  it("opens Settings from the customize button", async () => {
    const { h } = await mount(<WidgetStrip />);
    fireEvent.click(screen.getByRole("button", { name: "Customize widgets" }));
    expect(h.stores.ui.getState().view).toBe("settings");
  });
});

describe("home", () => {
  it("has a brief me now button and the briefing card", async () => {
    const { briefing } = await mount(<HomeScreen />);
    fireEvent.click(screen.getByRole("button", { name: "Brief me now" }));
    await waitFor(() => expect(briefing.api.now).toHaveBeenCalled());
    act(() => briefing.emitCard(CARD));
    expect(await screen.findByRole("region", { name: "Good morning" })).toBeInTheDocument();
  });
});

describe("widget window", () => {
  it("shows the chosen widgets at the chosen opacity", async () => {
    await mount(<WidgetsView />, {
      widgets: { settings: { items: ["status", "voice"], opacity: 0.6, enabled: true } },
    });
    const view = document.querySelector<HTMLElement>(".wg-window")!;
    expect(view.style.opacity).toBe("0.6");
    expect(screen.getAllByRole("region").map((tile) => tile.getAttribute("aria-label"))).toEqual([
      "Status",
      "Voice",
    ]);
    expect(view.dataset.clickThrough).toBeUndefined();
  });

  it("marks itself as click-through", async () => {
    await mount(<WidgetsView />, { widgets: { settings: { clickThrough: true } } });
    expect(document.querySelector<HTMLElement>(".wg-window")!.dataset.clickThrough).toBe("true");
  });

  it("can be dragged by its top bar and opens the app from it", async () => {
    const { h } = await mount(<WidgetsView />);
    const grip = document.querySelector(".wg-window__grip")!;
    expect(grip).toHaveAttribute("data-tauri-drag-region");
    const showMain = vi.spyOn(h.fake.bridge.desktop, "showMain");
    fireEvent.click(screen.getByRole("button", { name: "Open Jarvis" }));
    expect(showMain).toHaveBeenCalled();
  });

  it("shows a briefing as a short card", async () => {
    const { briefing } = await mount(<WidgetsView />);
    act(() => briefing.emitCard(CARD));
    expect(await screen.findByRole("region", { name: "Good morning" })).toBeInTheDocument();
  });

  it("tells the native side how tall it needs to be", async () => {
    const heights: number[] = [];
    let callback: ResizeObserverCallback = () => undefined;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: ResizeObserverCallback) {
          callback = cb;
        }
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
    const { widgets } = await mount(<WidgetsView />);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      height: 300,
    } as DOMRect);
    callback([], {} as ResizeObserver);
    heights.push(...widgets.heights);
    await waitFor(() => expect(widgets.heights).toContain(316));
    callback([], {} as ResizeObserver);
    expect(widgets.heights.filter((height) => height === 316)).toHaveLength(1);
  });

  it("attaches as soon as the main window connects, even if it started first", async () => {
    const stored: { url: string | null; hasKey: boolean } = { url: null, hasKey: false };
    const desktop = createFakeDesktop();
    const fake = createFakeBridge({ stored, desktop: desktop.api });
    const connection = createConnectionStore(fake.bridge);
    const ui = createUiStore({ load: async () => DEFAULT_PREFS, save: async () => undefined });
    render(<WidgetsApp connection={connection} ui={ui} bridge={fake.bridge} />);
    expect(await screen.findByText(/Not connected/)).toBeInTheDocument();
    expect(fake.mocks.connect).not.toHaveBeenCalled();
    stored.url = "ws://nas:3000/ws";
    stored.hasKey = true;
    act(() => desktop.emitConnectionStarted());
    await waitFor(() => expect(fake.mocks.connect).toHaveBeenCalledTimes(1));
    fake.open();
    await waitFor(() => expect(connection.getState().phase).toBe("connected"));
    expect(screen.queryByText(/Not connected/)).not.toBeInTheDocument();
  });

  it("does not reconnect again while it is already connected", async () => {
    const stored = { url: "ws://nas:3000/ws", hasKey: true };
    const desktop = createFakeDesktop();
    const fake = createFakeBridge({ stored, desktop: desktop.api });
    const connection = createConnectionStore(fake.bridge);
    const ui = createUiStore({ load: async () => DEFAULT_PREFS, save: async () => undefined });
    render(<WidgetsApp connection={connection} ui={ui} bridge={fake.bridge} />);
    await waitFor(() => expect(fake.mocks.connect).toHaveBeenCalledTimes(1));
    fake.open();
    await waitFor(() => expect(connection.getState().phase).toBe("connected"));
    act(() => desktop.emitConnectionStarted());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.mocks.connect).toHaveBeenCalledTimes(1);
  });
});

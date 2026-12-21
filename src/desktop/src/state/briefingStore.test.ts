import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, defaultReplies } from "@/test/harness";
import {
  createFakeBriefing,
  createFakeWidgets,
  type FakeBriefingOptions,
} from "@/test/fakeAmbient";
import { createFakeVoice, MODELS, voiceModel, voiceState } from "@/test/fakeVoice";
import type { FakeVoiceOptions } from "@/test/fakeVoice";
import type { BriefingDue } from "@/lib/briefing";

vi.stubEnv("TZ", "Europe/Berlin");

const at = (hour: number, minute = 0) => new Date(2026, 11, 21, hour, minute).getTime();

const TTS_READY = MODELS.map((model) =>
  model.id === "piper-lessac" ? { ...model, installed: true } : model,
);

interface Options {
  briefing?: FakeBriefingOptions;
  voice?: FakeVoiceOptions;
  weatherError?: boolean;
}

async function setup(options: Options = {}) {
  const briefing = createFakeBriefing(options.briefing);
  const voice = createFakeVoice({ models: TTS_READY, ...options.voice });
  const widgets = createFakeWidgets({ settings: { weatherLocation: "Berlin" } });
  const requests: Array<Record<string, unknown>> = [];
  const harness = await createHarness({
    briefing: briefing.api,
    voice: voice.api,
    widgets: widgets.api,
    autoReply: (frame) => {
      requests.push(frame);
      if (frame.type === "agenda_get") {
        return [
          {
            type: "agenda_response",
            id: "a1",
            requestId: frame.id,
            tasks: [
              {
                id: "t1",
                instructions: "Send the weekly report",
                dueAt: at(16),
                recurringEveryMs: null,
                status: "pending",
                lastError: null,
              },
            ],
            events: [
              {
                id: "e1",
                title: "Design review",
                location: "Room 4",
                startAt: at(14),
                endAt: null,
              },
            ],
          },
        ];
      }
      if (frame.type === "weather_get") {
        if (options.weatherError) {
          return [
            {
              type: "error",
              id: "w0",
              requestId: frame.id,
              code: "HANDLER_ERROR",
              message: "Weather is not available right now.",
            },
          ];
        }
        return [
          {
            type: "weather_response",
            id: "w1",
            requestId: frame.id,
            location: "Berlin, Germany",
            tempC: 7,
            feelsLikeC: 4,
            humidityPercent: 80,
            windKmph: 10,
            description: "Light rain",
          },
        ];
      }
      return defaultReplies(frame);
    },
  });
  vi.setSystemTime(at(7, 30));
  await harness.stores.voice.getState().load();
  return { ...harness, briefing, voice, widgets, requests };
}

const due = (kind: BriefingDue["kind"], reason: BriefingDue["reason"] = "scheduled") => ({
  kind,
  reason,
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a delivered briefing", () => {
  it("assembles the card from the agenda, publishes it and notifies once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup({ briefing: { settings: { weather: true } } });
    await t.stores.briefing.getState().receive(due("morning"));
    const card = t.stores.briefing.getState().card;
    expect(card?.title).toBe("Good morning");
    expect(card?.sections.map((section) => section.id)).toEqual(["agenda", "weather", "tasks"]);
    expect(t.briefing.published).toHaveLength(1);
    expect(t.notifications).toEqual([{ title: "Good morning", body: card?.headline }]);
    expect(t.stores.briefing.getState().lastNotified).toBe(true);
    t.stop();
  });

  it("asks the server for the weather at the configured place", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup();
    await t.stores.briefing.getState().receive(due("morning"));
    const request = t.requests.find((frame) => frame.type === "weather_get");
    expect(request).toMatchObject({ location: "Berlin" });
    t.stop();
  });

  it("still delivers when the weather lookup fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup({ weatherError: true });
    await t.stores.briefing.getState().receive(due("morning"));
    const ids = t.stores.briefing.getState().card?.sections.map((section) => section.id);
    expect(ids).toEqual(["agenda", "tasks"]);
    t.stop();
  });

  it("leaves the weather out when it is switched off, and for the evening wrap-up", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const off = await setup({ briefing: { settings: { weather: false } } });
    await off.stores.briefing.getState().receive(due("morning"));
    expect(off.requests.some((frame) => frame.type === "weather_get")).toBe(false);
    off.stop();
    const evening = await setup();
    await evening.stores.briefing.getState().receive(due("evening"));
    expect(evening.requests.some((frame) => frame.type === "weather_get")).toBe(false);
    evening.stop();
  });

  it("does not send a system notification when they are off, paused or it is quiet", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const off = await setup({ briefing: { settings: { notify: false } } });
    await off.stores.briefing.getState().receive(due("morning"));
    expect(off.notifications).toEqual([]);
    off.stop();

    const quiet = await setup({ briefing: { quiet: true } });
    await quiet.stores.briefing.getState().receive(due("morning"));
    expect(quiet.notifications).toEqual([]);
    expect(quiet.stores.briefing.getState().card).not.toBeNull();
    quiet.stop();

    const paused = await setup({});
    await paused.stores.desktop.getState().update({ notificationsPaused: true });
    await paused.stores.briefing.getState().receive(due("morning"));
    expect(paused.notifications).toEqual([]);
    paused.stop();
  });

  it("keeps a manual briefing quiet when the window is already in front", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup();
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    await t.stores.briefing.getState().receive(due("manual", "manual"));
    expect(t.notifications).toEqual([]);
    focused.mockRestore();
    t.stop();
  });
});

describe("reading a briefing aloud", () => {
  it("speaks the card when allowed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup({ briefing: { settings: { speak: true } } });
    await t.stores.briefing.getState().receive(due("morning"));
    expect(t.voice.spoken).toHaveLength(1);
    expect(t.voice.spoken[0]).toBe(t.stores.briefing.getState().card?.spoken);
    expect(t.stores.briefing.getState().lastSpeech).toBe("ok");
    t.stop();
  });

  it("stays silent unless briefings are set to be spoken", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup();
    await t.stores.briefing.getState().receive(due("morning"));
    expect(t.voice.spoken).toEqual([]);
    expect(t.stores.briefing.getState().lastSpeech).toBe("disabled");
    t.stop();
  });

  it("obeys the voice preference of never speaking", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup({
      briefing: { settings: { speak: true } },
      voice: { settings: { speakMode: "never" } },
    });
    await t.stores.briefing.getState().receive(due("morning"));
    expect(t.voice.spoken).toEqual([]);
    expect(t.stores.briefing.getState().lastSpeech).toBe("voice-never");
    t.stop();
  });

  it("stays silent in quiet hours but still shows the card", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup({ briefing: { settings: { speak: true }, quiet: true } });
    await t.stores.briefing.getState().receive(due("manual", "manual"));
    expect(t.voice.spoken).toEqual([]);
    expect(t.stores.briefing.getState().lastSpeech).toBe("quiet");
    expect(t.stores.briefing.getState().card).not.toBeNull();
    t.stop();
  });

  it("does not interrupt someone who is talking", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup({
      briefing: { settings: { speak: true } },
      voice: { state: voiceState({ phase: "listening" }) },
    });
    await t.stores.briefing.getState().receive(due("morning"));
    expect(t.voice.spoken).toEqual([]);
    expect(t.stores.briefing.getState().lastSpeech).toBe("busy");
    t.stop();
  });

  it("does not speak when the local voice is not installed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup({
      briefing: { settings: { speak: true } },
      voice: { models: [voiceModel({ id: "piper-lessac", kind: "tts" })] },
    });
    await t.stores.briefing.getState().receive(due("morning"));
    expect(t.voice.spoken).toEqual([]);
    expect(t.stores.briefing.getState().lastSpeech).toBe("unavailable");
    t.stop();
  });

  it("stops speaking when the card is dismissed or snoozed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup({ briefing: { settings: { speak: true } } });
    await t.stores.briefing.getState().receive(due("morning"));
    t.stores.briefing.getState().dismiss();
    expect(t.voice.api.stopSpeaking).toHaveBeenCalledTimes(1);
    await t.stores.briefing.getState().receive(due("morning", "snooze"));
    t.stores.briefing.getState().snooze(15);
    expect(t.voice.api.stopSpeaking).toHaveBeenCalledTimes(2);
    t.stop();
  });
});

describe("snooze, dismiss and brief me now", () => {
  it("dismisses the current card", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup();
    await t.stores.briefing.getState().receive(due("morning"));
    const id = t.stores.briefing.getState().card?.id;
    t.stores.briefing.getState().dismiss();
    expect(t.stores.briefing.getState().card).toBeNull();
    expect(t.briefing.dismissed).toEqual([id]);
    t.stores.briefing.getState().dismiss();
    expect(t.briefing.dismissed).toHaveLength(1);
    t.stop();
  });

  it("snoozes the current card for the chosen time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup();
    await t.stores.briefing.getState().receive(due("evening"));
    const id = t.stores.briefing.getState().card?.id;
    t.stores.briefing.getState().snooze(60);
    expect(t.briefing.snoozed).toEqual([{ id, minutes: 60 }]);
    expect(t.stores.briefing.getState().card).toBeNull();
    t.stop();
  });

  it("asks the native side to brief now", async () => {
    const t = await setup();
    await t.stores.briefing.getState().briefNow();
    expect(t.briefing.api.now).toHaveBeenCalledTimes(1);
    t.stop();
  });

  it("follows cards published or cleared from other windows", async () => {
    const t = await setup();
    const card = {
      id: "x",
      kind: "morning" as const,
      title: "Good morning",
      headline: "2 events",
      createdAt: 1,
      sections: [],
      spoken: "Good morning.",
    };
    t.briefing.emitCard(card);
    expect(t.stores.briefing.getState().card).toEqual(card);
    t.briefing.emitCard(null);
    expect(t.stores.briefing.getState().card).toBeNull();
    t.stop();
  });
});

describe("timing of delivery", () => {
  it("delivers a briefing that was due before the window was ready", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup({ briefing: { pending: [due("morning")] } });
    await vi.waitFor(() => expect(t.stores.briefing.getState().card).not.toBeNull());
    t.stop();
  });

  it("reacts to a due event from the native clock", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup();
    t.briefing.emitDue(due("evening"));
    await vi.waitFor(() => expect(t.stores.briefing.getState().card?.kind).toBe("evening"));
    t.stop();
  });

  it("holds a briefing until the server connection is back", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup();
    t.fake.emitStatus({ state: "reconnecting", willReconnect: true });
    await vi.waitFor(() => expect(t.connection.getState().phase).toBe("reconnecting"));
    await t.stores.briefing.getState().receive(due("morning"));
    expect(t.stores.briefing.getState().card).toBeNull();
    t.fake.open();
    await vi.waitFor(() => expect(t.stores.briefing.getState().card?.kind).toBe("morning"));
    t.stop();
  });

  it("forgets a held briefing that is hours old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup();
    t.fake.emitStatus({ state: "reconnecting", willReconnect: true });
    await vi.waitFor(() => expect(t.connection.getState().phase).toBe("reconnecting"));
    await t.stores.briefing.getState().receive(due("morning"));
    vi.setSystemTime(at(11, 0));
    t.fake.open();
    await vi.waitFor(() => expect(t.connection.getState().phase).toBe("connected"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(t.stores.briefing.getState().card).toBeNull();
    t.stop();
  });
});

describe("briefing settings", () => {
  it("saves a change and rolls it back on failure", async () => {
    const t = await setup();
    await t.stores.briefing.getState().update({ speak: true });
    expect(t.briefing.settings().speak).toBe(true);
    t.stop();
    const broken = await setup({ briefing: { setError: { code: "x", message: "No disk." } } });
    await broken.stores.briefing.getState().update({ speak: true });
    expect(broken.stores.briefing.getState().settings.speak).toBe(false);
    expect(broken.stores.briefing.getState().error).toBe("No disk.");
    broken.stop();
  });

  it("follows settings changed elsewhere", async () => {
    const t = await setup();
    t.briefing.emitSettings({ ...t.briefing.settings(), speak: true });
    expect(t.stores.briefing.getState().settings.speak).toBe(true);
    t.stop();
  });
});

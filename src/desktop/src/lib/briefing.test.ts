import { describe, expect, it, vi } from "vitest";
import type { AgendaEvent, AgendaTask, ProactiveEntry } from "@shared/protocol";
import {
  assembleBriefing,
  DEFAULT_BRIEFING_SETTINGS,
  parseHm,
  speakDecision,
  startOfDay,
  titleFor,
  weatherLine,
  type BriefingInput,
  type SpeakGate,
} from "./briefing";
import { DEFAULT_VOICE_SETTINGS } from "./voice";

vi.stubEnv("TZ", "Europe/Berlin");

const local = (y: number, m: number, d: number, h = 0, min = 0) =>
  new Date(y, m - 1, d, h, min).getTime();

const NOW = local(2026, 12, 21, 7, 30);

const event = (id: string, title: string, startAt: number, extra: Partial<AgendaEvent> = {}) =>
  ({ id, title, location: null, startAt, endAt: null, ...extra }) as AgendaEvent;

const task = (id: string, instructions: string, dueAt: number, extra: Partial<AgendaTask> = {}) =>
  ({
    id,
    instructions,
    dueAt,
    recurringEveryMs: null,
    status: "pending",
    lastError: null,
    ...extra,
  }) as AgendaTask;

const entry = (id: string, title: string, content: string, firedAt: number, status = "ok") =>
  ({ id, title, content, firedAt, status }) as ProactiveEntry;

function input(overrides: Partial<BriefingInput> = {}): BriefingInput {
  return {
    kind: "morning",
    now: NOW,
    events: [],
    tasks: [],
    unread: [],
    recent: [],
    weather: null,
    locale: "en-US",
    id: "card-1",
    ...overrides,
  };
}

describe("times", () => {
  it("parses strict 24 hour times", () => {
    expect(parseHm("07:05")).toBe(425);
    expect(parseHm("23:59")).toBe(1439);
    for (const bad of ["7:05", "24:00", "12:60", "noon", ""]) expect(parseHm(bad)).toBeNull();
  });

  it("finds local midnight, including on 23 and 25 hour days", () => {
    const spring = local(2027, 3, 28, 10);
    expect(startOfDay(spring)).toBe(local(2027, 3, 28));
    expect(startOfDay(spring, 1) - startOfDay(spring)).toBe(23 * 3_600_000);
    const autumn = local(2026, 10, 25, 10);
    expect(startOfDay(autumn, 1) - startOfDay(autumn)).toBe(25 * 3_600_000);
    expect(startOfDay(local(2026, 12, 31, 23, 59), 1)).toBe(local(2027, 1, 1));
  });
});

describe("morning briefing content", () => {
  it("lists what is left today in order, and leaves tomorrow out", () => {
    const card = assembleBriefing(
      input({
        events: [
          event("e3", "Tomorrow standup", local(2026, 12, 22, 9)),
          event("e2", "Design review", local(2026, 12, 21, 14), { location: "Room 4" }),
          event("e1", "Dentist", local(2026, 12, 21, 9, 15)),
          event("e0", "Already over", local(2026, 12, 21, 6), { endAt: local(2026, 12, 21, 7) }),
        ],
      }),
    );
    const agenda = card.sections.find((section) => section.id === "agenda");
    expect(agenda?.items.map((item) => item.text)).toEqual([
      "9:15 AM · Dentist",
      "2:00 PM · Design review",
    ]);
    expect(agenda?.items[1].detail).toBe("Room 4");
    expect(card.headline).toBe("2 events");
    expect(card.title).toBe("Good morning");
    expect(card.id).toBe("card-1");
  });

  it("keeps an event that started but has not ended yet", () => {
    const card = assembleBriefing(
      input({
        events: [event("e", "Workshop", local(2026, 12, 21, 7), { endAt: local(2026, 12, 21, 9) })],
      }),
    );
    expect(card.sections[0].items[0].text).toContain("Workshop");
  });

  it("counts overdue, due and failed tasks, with the reason for a failure", () => {
    const card = assembleBriefing(
      input({
        tasks: [
          task("t1", "Send the weekly report", local(2026, 12, 21, 16)),
          task("t2", "Water the plants", local(2026, 12, 20, 8)),
          task("t3", "Back up the notes", local(2026, 12, 21, 3), {
            status: "failed",
            lastError: "disk full",
          }),
          task("t4", "Next week thing", local(2026, 12, 28, 8)),
        ],
      }),
    );
    const tasks = card.sections.find((section) => section.id === "tasks");
    expect(tasks?.items.map((item) => item.text)).toEqual([
      "Water the plants",
      "Back up the notes",
      "Send the weekly report",
    ]);
    expect(tasks?.items.map((item) => item.detail)).toEqual([
      "Overdue",
      "disk full",
      "Due 4:00 PM",
    ]);
    expect(tasks?.items[1].tone).toBe("warning");
    expect(card.headline).toBe("3 tasks");
  });

  it("lists unread results and failures from the last day as worth a look", () => {
    const card = assembleBriefing(
      input({
        unread: [entry("u1", "Morning brief", "Three meetings today.", NOW - 3_600_000)],
        recent: [
          entry("u1", "Morning brief", "Three meetings today.", NOW - 3_600_000),
          entry("f1", "Backup", "disk full", NOW - 5 * 3_600_000, "failed"),
          entry("f2", "Old failure", "ancient", NOW - 3 * 86_400_000, "failed"),
          entry("ok", "Fine", "all good", NOW - 4 * 3_600_000),
        ],
      }),
    );
    const results = card.sections.find((section) => section.id === "results");
    expect(results?.items).toEqual([{ text: "Morning brief", detail: "Three meetings today." }]);
    const worth = card.sections.find((section) => section.id === "highlights");
    expect(worth?.items.map((item) => item.text)).toEqual(["Backup"]);
    expect(worth?.items[0].tone).toBe("warning");
    expect(card.headline).toBe("1 new result");
  });

  it("does not list a failure twice when it is also unread", () => {
    const failed = entry("f1", "Backup", "disk full", NOW - 3_600_000, "failed");
    const card = assembleBriefing(input({ unread: [failed], recent: [failed] }));
    expect(card.sections.map((section) => section.id)).toEqual(["results"]);
  });

  it("adds the weather when there is some", () => {
    const card = assembleBriefing(
      input({
        weather: {
          location: "Berlin, Germany",
          tempC: 7,
          feelsLikeC: 4,
          description: "Light rain",
        },
      }),
    );
    const weather = card.sections.find((section) => section.id === "weather");
    expect(weather?.title).toBe("Weather in Berlin, Germany");
    expect(weather?.items[0].text).toBe("Light rain, 7°C, feels like 4°");
    expect(card.spoken).toContain("Outside it is Light rain, 7°C, feels like 4°.");
  });

  it("says so when there is nothing to report", () => {
    const card = assembleBriefing(input());
    expect(card.sections).toEqual([]);
    expect(card.headline).toBe("Nothing on your plate today.");
    expect(card.spoken).toBe("Good morning. You have no events left today.");
  });

  it("trims long text and caps long lists", () => {
    const long = "x".repeat(400);
    const tasks = Array.from({ length: 9 }, (_, index) =>
      task(`t${index}`, long, local(2026, 12, 21, 8 + index)),
    );
    const card = assembleBriefing(input({ tasks }));
    const section = card.sections[0];
    expect(section.items).toHaveLength(5);
    expect(section.items[0].text.length).toBeLessThanOrEqual(110);
    expect(card.headline).toBe("9 tasks");
  });
});

describe("spoken text", () => {
  it("is plain sentences with the first event and the counts", () => {
    const card = assembleBriefing(
      input({
        events: [
          event("e1", "Dentist", local(2026, 12, 21, 9, 15)),
          event("e2", "Design review", local(2026, 12, 21, 14)),
        ],
        tasks: [task("t1", "Send the weekly report", local(2026, 12, 21, 16))],
        unread: [entry("u1", "Morning brief", "Three meetings today.", NOW)],
      }),
    );
    expect(card.spoken).toBe(
      "Good morning. You have 2 events today. First up, Dentist at 9:15 AM. 1 task need attention. Send the weekly report. One new message from me: Three meetings today.",
    );
    expect(card.spoken).not.toMatch(/[*#_`]/);
  });
});

describe("evening wrap-up", () => {
  const evening = local(2026, 12, 21, 18, 30);

  it("covers what is still open, what got done and tomorrow", () => {
    const card = assembleBriefing(
      input({
        kind: "evening",
        now: evening,
        events: [
          event("e1", "Dentist", local(2026, 12, 21, 9)),
          event("e2", "Standup", local(2026, 12, 22, 9, 30)),
          event("e3", "Day after", local(2026, 12, 23, 9)),
        ],
        tasks: [task("t1", "Send the weekly report", local(2026, 12, 21, 16))],
        unread: [entry("u1", "Evening digest", "Quiet day.", evening - 60_000)],
        recent: [
          entry("d1", "Inbox sweep", "Archived 14 mails", local(2026, 12, 21, 12)),
          entry("d0", "Yesterday", "old", local(2026, 12, 20, 12)),
        ],
      }),
    );
    expect(card.title).toBe("Evening wrap-up");
    expect(card.sections.map((section) => section.id)).toEqual([
      "tasks",
      "results",
      "today",
      "tomorrow",
    ]);
    expect(card.sections[0].title).toBe("Still open today");
    expect(card.sections[2].items.map((item) => item.text)).toEqual(["Inbox sweep"]);
    expect(card.sections[3].items.map((item) => item.text)).toEqual(["9:30 AM · Standup"]);
    expect(card.headline).toBe("1 task still open, 1 new result, 1 event tomorrow");
    expect(card.spoken).toContain("Tomorrow starts with Standup at 9:30 AM.");
    expect(card.sections.some((section) => section.id === "weather")).toBe(false);
  });

  it("is calm when everything is done", () => {
    const card = assembleBriefing(input({ kind: "evening", now: evening }));
    expect(card.headline).toBe("All wrapped up for today.");
    expect(card.spoken).toContain("Nothing is scheduled for tomorrow yet.");
  });
});

describe("days that are not 24 hours long", () => {
  it("treats the 23 hour spring day as one day", () => {
    const now = local(2027, 3, 28, 0, 30);
    const card = assembleBriefing(
      input({
        now,
        events: [
          event("e1", "Early", local(2027, 3, 28, 1, 30)),
          event("e2", "Late", local(2027, 3, 28, 23, 30)),
          event("e3", "Next day", local(2027, 3, 29, 0, 15)),
        ],
      }),
    );
    expect(card.sections[0].items.map((item) => item.text.split(" · ")[1])).toEqual([
      "Early",
      "Late",
    ]);
  });

  it("treats the 25 hour autumn day as one day", () => {
    const now = local(2026, 10, 25, 0, 30);
    const card = assembleBriefing(
      input({
        now,
        events: [
          event("e1", "Night", local(2026, 10, 25, 3, 30)),
          event("e2", "Late", local(2026, 10, 25, 23, 45)),
          event("e3", "Next day", local(2026, 10, 26, 0, 5)),
        ],
      }),
    );
    expect(card.sections[0].items).toHaveLength(2);
  });

  it("tomorrow in the wrap-up is the next local day across a DST change", () => {
    const now = local(2027, 3, 27, 18, 30);
    const card = assembleBriefing(
      input({
        kind: "evening",
        now,
        events: [
          event("e1", "Sunday brunch", local(2027, 3, 28, 11)),
          event("e2", "Monday", local(2027, 3, 29, 9)),
        ],
      }),
    );
    expect(card.sections.find((section) => section.id === "tomorrow")?.items).toHaveLength(1);
  });
});

describe("titles and weather text", () => {
  it("names a manual briefing after the time of day", () => {
    expect(titleFor("manual", local(2026, 12, 21, 8))).toBe("Good morning");
    expect(titleFor("manual", local(2026, 12, 21, 14))).toBe("Your briefing");
    expect(titleFor("manual", local(2026, 12, 21, 21))).toBe("Evening briefing");
  });

  it("only mentions feels-like when it differs", () => {
    expect(weatherLine({ location: "x", tempC: 7.2, feelsLikeC: 7.4, description: "Clear" })).toBe(
      "Clear, 7°C",
    );
    expect(weatherLine({ location: "x", tempC: 7, feelsLikeC: 3, description: "" })).toBe(
      "7°C, feels like 3°",
    );
  });
});

describe("whether a briefing is read aloud", () => {
  const gate = (overrides: Partial<SpeakGate> = {}): SpeakGate => ({
    briefing: { ...DEFAULT_BRIEFING_SETTINGS, speak: true },
    voice: DEFAULT_VOICE_SETTINGS,
    phase: "off",
    quiet: false,
    notificationsPaused: false,
    canSpeak: true,
    ...overrides,
  });

  it("speaks when everything allows it", () => {
    expect(speakDecision(gate())).toEqual({ speak: true, reason: "ok" });
  });

  it("stays silent when the setting is off", () => {
    expect(speakDecision(gate({ briefing: DEFAULT_BRIEFING_SETTINGS }))).toEqual({
      speak: false,
      reason: "disabled",
    });
  });

  it("respects a voice preference of never reading replies aloud", () => {
    const voice = { ...DEFAULT_VOICE_SETTINGS, speakMode: "never" as const };
    expect(speakDecision(gate({ voice })).reason).toBe("voice-never");
    for (const speakMode of ["always", "voice"] as const) {
      expect(speakDecision(gate({ voice: { ...DEFAULT_VOICE_SETTINGS, speakMode } })).speak).toBe(
        true,
      );
    }
  });

  it("is silent during quiet hours and while notifications are paused", () => {
    expect(speakDecision(gate({ quiet: true })).reason).toBe("quiet");
    expect(speakDecision(gate({ notificationsPaused: true })).reason).toBe("paused");
  });

  it("never talks over the user or Jarvis", () => {
    for (const phase of ["listening", "transcribing", "speaking"] as const) {
      expect(speakDecision(gate({ phase })).reason).toBe("busy");
    }
    expect(speakDecision(gate({ phase: "armed" })).speak).toBe(true);
  });

  it("is silent when there is no way to speak", () => {
    expect(speakDecision(gate({ canSpeak: false })).reason).toBe("unavailable");
  });

  it("checks the gates in a stable order", () => {
    expect(
      speakDecision(
        gate({
          briefing: DEFAULT_BRIEFING_SETTINGS,
          quiet: true,
          canSpeak: false,
          phase: "listening",
        }),
      ).reason,
    ).toBe("disabled");
  });
});

import { describe, expect, it } from "vitest";
import type { AgendaEvent, AgendaTask } from "@shared/protocol";
import { ANCHORS, DEFAULT_WIDGET_SETTINGS, sanitiseWidgetSettings, WIDGET_KINDS } from "./widgets";
import { autonomyLabel, nextItems, untilLabel, voiceSummary } from "./widgetData";

describe("widget settings", () => {
  it("falls back to the defaults for anything missing or broken", () => {
    expect(sanitiseWidgetSettings(null)).toEqual(DEFAULT_WIDGET_SETTINGS);
    expect(sanitiseWidgetSettings({ anchor: "nowhere" as never, opacity: "dim" as never })).toEqual(
      DEFAULT_WIDGET_SETTINGS,
    );
  });

  it("keeps a valid choice", () => {
    const next = sanitiseWidgetSettings({
      enabled: true,
      startWithApp: true,
      anchor: "bottom-left",
      opacity: 0.6,
      clickThrough: true,
      alwaysOnTop: false,
      monitor: "DP-1|0,0|1920x1080",
      weatherLocation: "  Lisbon ",
    });
    expect(next).toMatchObject({
      enabled: true,
      startWithApp: true,
      anchor: "bottom-left",
      opacity: 0.6,
      clickThrough: true,
      alwaysOnTop: false,
      monitor: "DP-1|0,0|1920x1080",
      weatherLocation: "Lisbon",
    });
  });

  it("clamps opacity, drops unknown or repeated widgets and keeps the order", () => {
    expect(sanitiseWidgetSettings({ opacity: 4 }).opacity).toBe(1);
    expect(sanitiseWidgetSettings({ opacity: 0 }).opacity).toBe(0.3);
    expect(sanitiseWidgetSettings({ opacity: Number.NaN }).opacity).toBe(
      DEFAULT_WIDGET_SETTINGS.opacity,
    );
    expect(
      sanitiseWidgetSettings({ items: ["voice", "bogus", "next", "voice"] as never }).items,
    ).toEqual(["voice", "next"]);
    expect(sanitiseWidgetSettings({ items: [] }).items).toEqual([]);
  });

  it("knows every kind and anchor the native side uses", () => {
    expect(WIDGET_KINDS).toEqual(["next", "weather", "status", "voice", "proactive"]);
    expect(ANCHORS).toHaveLength(9);
    expect(ANCHORS).toContain("free");
  });
});

describe("widget data", () => {
  const now = new Date(2026, 11, 21, 9, 0).getTime();
  const event = (id: string, title: string, startAt: number, endAt: number | null = null) =>
    ({ id, title, location: null, startAt, endAt }) as AgendaEvent;
  const task = (id: string, instructions: string, dueAt: number) =>
    ({
      id,
      instructions,
      dueAt,
      recurringEveryMs: null,
      status: "pending",
      lastError: null,
    }) as AgendaTask;

  it("orders events and tasks together and drops events that are over", () => {
    const items = nextItems(
      [
        event("e1", "Over", now - 7_200_000, now - 3_600_000),
        event("e2", "Standup", now + 1_800_000),
      ],
      [task("t1", "Water plants", now + 600_000), task("t2", "Report", now + 7_200_000)],
      now,
    );
    expect(items.map((item) => item.title)).toEqual(["Water plants", "Standup", "Report"]);
    expect(nextItems([], [], now)).toEqual([]);
    expect(
      nextItems(
        [event("e", "A", now + 1), event("f", "B", now + 2), event("g", "C", now + 3)],
        [],
        now,
        2,
      ),
    ).toHaveLength(2);
  });

  it("describes when something is due", () => {
    expect(untilLabel(now - 1000, now)).toBe("now");
    expect(untilLabel(now + 12 * 60_000, now)).toBe("in 12 min");
    expect(untilLabel(now + 3 * 3_600_000, now)).toMatch(/12|PM|:/);
    expect(untilLabel(now + 30 * 3_600_000, now)).toMatch(/^[A-Za-z]{3} \d/);
    expect(untilLabel(now - 30 * 60_000, now)).toBe("overdue");
    expect(untilLabel(now - 2 * 60_000, now)).toBe("now");
  });

  it("summarises voice and autonomy for reading", () => {
    expect(voiceSummary("off", false, false, false)).toBe("Voice is off");
    expect(voiceSummary("off", false, true, false)).toBe("Ready");
    expect(voiceSummary("off", true, true, false)).toBe("Paused");
    expect(voiceSummary("armed", false, true, false)).toBe("Listening for the wake word");
    expect(voiceSummary("speaking", false, true, true)).toBe("Speaking");
    expect(autonomyLabel(null)).toBe("Unknown");
    expect(autonomyLabel("full")).toBe("Full autonomous");
    expect(autonomyLabel("on")).toBe("Autonomous");
    expect(autonomyLabel("ask")).toBe("Asks first");
  });
});

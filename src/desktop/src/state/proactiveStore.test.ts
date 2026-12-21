import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "@/test/harness";
import { toastCopy } from "./proactiveStore";

let harness: Harness | null = null;

afterEach(() => {
  harness?.stop();
  harness = null;
});

const entry = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: "Morning brief",
  firedAt: 1_766_200_000_000,
  status: "ok",
  content: "Three meetings today.",
  ...extra,
});

function acks(h: Harness) {
  return h.fake.sentFrames().filter((frame) => frame.type === "proactive_ack");
}

describe("proactive messages", () => {
  it("counts pending messages on connect and toasts once", async () => {
    const h = (harness = await createHarness());
    h.emit({ type: "proactive_pending", messages: [entry("p1"), entry("p2")] });
    expect(h.stores.proactive.getState().unread.map((item) => item.id)).toEqual(["p1", "p2"]);
    const toasts = h.ui.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].title).toBe("2 new messages from Jarvis");
    expect(toasts[0].action?.label).toBe("Open");
  });

  it("does not acknowledge anything until the messages are seen", async () => {
    const h = (harness = await createHarness());
    h.emit({ type: "proactive_pending", messages: [entry("p1")] });
    h.emit({ type: "proactive_message", message: entry("p2") });
    expect(acks(h)).toHaveLength(0);
    expect(h.stores.proactive.getState().unread).toHaveLength(2);
  });

  it("acknowledges exactly the unread ids once they are seen", async () => {
    const h = (harness = await createHarness());
    h.emit({ type: "proactive_pending", messages: [entry("p1")] });
    h.emit({ type: "proactive_message", message: entry("p2") });
    expect(h.stores.proactive.getState().reportSeen()).toBe(2);
    expect(acks(h)).toHaveLength(1);
    expect(acks(h)[0].ids).toEqual(["p1", "p2"]);
    expect(h.stores.proactive.getState().unread).toHaveLength(0);
    expect(h.stores.proactive.getState().reportSeen()).toBe(0);
    expect(acks(h)).toHaveLength(1);
  });

  it("ignores a replay of an entry that was already acknowledged", async () => {
    const h = (harness = await createHarness());
    h.emit({ type: "proactive_pending", messages: [entry("p1")] });
    h.stores.proactive.getState().reportSeen();
    const toasts = h.ui.getState().toasts.length;
    h.emit({ type: "proactive_pending", messages: [entry("p1")] });
    expect(h.stores.proactive.getState().unread).toHaveLength(0);
    expect(h.ui.getState().toasts).toHaveLength(toasts);
  });

  it("deduplicates entries that arrive twice before being seen", async () => {
    const h = (harness = await createHarness());
    h.emit({ type: "proactive_message", message: entry("p1") });
    h.emit({ type: "proactive_pending", messages: [entry("p1")] });
    expect(h.stores.proactive.getState().unread).toHaveLength(1);
  });

  it("keeps entries unread when the acknowledgement cannot be sent", async () => {
    const h = (harness = await createHarness());
    h.emit({ type: "proactive_message", message: entry("p1") });
    h.fake.emitStatus({ state: "reconnecting", attempt: 1, delayMs: 500, willReconnect: true });
    expect(h.stores.proactive.getState().reportSeen()).toBe(0);
    expect(h.stores.proactive.getState().unread).toHaveLength(1);
  });

  it("describes a single message in the toast", () => {
    const copy = toastCopy([entry("p1", { content: "Line one\nline two" }) as never]);
    expect(copy.title).toBe("Morning brief");
    expect(copy.message).toBe("Line one line two");
  });
});

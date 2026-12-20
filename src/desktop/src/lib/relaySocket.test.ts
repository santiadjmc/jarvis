import { describe, expect, it, vi } from "vitest";
import {
  encodeAudioFrame,
  validateServerMessage,
  decodeAudioFrame,
  CLOSE_CODES,
} from "@shared/protocol";
import { RelaySocket } from "./relaySocket";
import { CONNECTED_FRAME } from "@/test/fakeBridge";

function socket() {
  const sendText = vi.fn();
  const sendBinary = vi.fn();
  return { socket: new RelaySocket({ sendText, sendBinary }), sendText, sendBinary };
}

describe("RelaySocket", () => {
  it("forwards text and binary sends to the native side", () => {
    const { socket: relay, sendText, sendBinary } = socket();
    relay.send("hello");
    relay.send(new Uint8Array([1, 2]));
    expect(sendText).toHaveBeenCalledWith("hello");
    expect(sendBinary).toHaveBeenCalledWith(new Uint8Array([1, 2]));
  });

  it("buffers frames that arrive before a listener is attached", () => {
    const { socket: relay } = socket();
    relay.receiveText("early");
    const seen: unknown[] = [];
    relay.addEventListener("message", (event) => seen.push((event as { data: unknown }).data));
    relay.receiveText("late");
    expect(seen).toEqual(["early", "late"]);
  });

  it("delivers binary frames as array buffers that decode with the shared helper", () => {
    const { socket: relay } = socket();
    const id = "3f2b8c1e-9a47-4d65-b1e0-5c7a2d9f4e10";
    const frame = encodeAudioFrame({ requestId: id, seq: 9, payload: new Uint8Array([7, 7]) });
    let received: unknown;
    relay.addEventListener("message", (event) => {
      received = (event as { data: unknown }).data;
    });
    relay.receiveBinary(frame);
    expect(received).toBeInstanceOf(ArrayBuffer);
    const decoded = decodeAudioFrame(new Uint8Array(received as ArrayBuffer));
    expect(decoded.ok && decoded.frame.seq).toBe(9);
  });

  it("closes once and refuses further sends", () => {
    const { socket: relay } = socket();
    const closes: unknown[] = [];
    relay.addEventListener("close", (event) => closes.push(event));
    relay.finish(4003, "Invalid API key");
    relay.finish(1006, "again");
    expect(closes).toEqual([{ code: 4003, reason: "Invalid API key" }]);
    expect(() => relay.send("x")).toThrow(/not open/);
  });
});

describe("incoming frame validation", () => {
  it("accepts a well-formed connected frame", () => {
    const result = validateServerMessage(JSON.parse(CONNECTED_FRAME));
    expect(result.success).toBe(true);
    if (result.success && result.data.type === "connected") {
      expect(result.data.features).toEqual(["chat", "voice"]);
    }
  });

  it("rejects frames with the wrong shape", () => {
    expect(validateServerMessage({ type: "connected", clientId: 1 }).success).toBe(false);
    expect(validateServerMessage({ type: "nonsense" }).success).toBe(false);
    expect(validateServerMessage("text").success).toBe(false);
  });

  it("exposes the close codes the error mapping relies on", () => {
    expect(CLOSE_CODES).toMatchObject({
      MISSING_KEY: 4001,
      TOO_MANY_ATTEMPTS: 4002,
      FORBIDDEN: 4003,
      RATE_LIMITED: 4008,
    });
  });
});

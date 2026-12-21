import type { SocketLike } from "@shared/protocol";

type Listener = (event: unknown) => void;
type EventName = "open" | "message" | "close" | "error";

export interface RelayHooks {
  sendText(text: string): void;
  sendBinary(data: Uint8Array): void;
}

export class RelaySocket implements SocketLike {
  readyState = 1;
  binaryType = "arraybuffer";
  private readonly listeners: Record<EventName, Listener[]> = {
    open: [],
    message: [],
    close: [],
    error: [],
  };

  private readonly backlog: Array<[EventName, unknown]> = [];

  constructor(private readonly hooks: RelayHooks) {}

  addEventListener(type: EventName, listener: Listener): void {
    this.listeners[type].push(listener);
    const waiting = this.backlog.filter(([name]) => name === type);
    if (waiting.length === 0) return;
    this.backlog.splice(0, this.backlog.length, ...this.backlog.filter(([name]) => name !== type));
    for (const [, event] of waiting) listener(event);
  }

  send(data: string | Uint8Array): void {
    if (this.readyState !== 1) throw new Error("WebSocket is not open");
    if (typeof data === "string") this.hooks.sendText(data);
    else this.hooks.sendBinary(data);
  }

  close(code = 1000, reason = ""): void {
    this.finish(code, reason);
  }

  receiveText(data: string): void {
    this.emit("message", { data });
  }

  receiveBinary(data: Uint8Array): void {
    const copy = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    this.emit("message", { data: copy });
  }

  finish(code: number, reason: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code, reason });
  }

  private emit(type: EventName, event: unknown): void {
    if (this.listeners[type].length === 0) {
      this.backlog.push([type, event]);
      return;
    }
    for (const listener of this.listeners[type]) listener(event);
  }
}

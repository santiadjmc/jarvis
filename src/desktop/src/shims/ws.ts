export class WebSocket {
  constructor() {
    throw new Error("The ws package is not available in the desktop app");
  }
}

export default { WebSocket };

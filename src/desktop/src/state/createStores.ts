import { createImageLoader } from "@/lib/attachmentImages";
import { createMemory, type Memory } from "@/lib/memory";
import type { NativeBridge } from "@/lib/bridge";
import { createCatalogStore } from "./catalogStore";
import { createChatStore, type ChatDeps } from "./chatStore";
import type { Stores } from "./context";
import type { ConnectionStore } from "./connectionStore";
import { createProactiveStore } from "./proactiveStore";
import { createSessionsStore } from "./sessionsStore";
import type { UiStore } from "./uiStore";

export function createStores(
  connection: ConnectionStore,
  ui: UiStore,
  bridge: NativeBridge,
  memory: Memory = createMemory(),
  overrides: Pick<ChatDeps, "schedule" | "now" | "uuid"> = {},
): Stores & { startAll(): () => void } {
  const catalog = createCatalogStore(connection);
  const sessions = createSessionsStore(connection);
  const chat = createChatStore({ connection, catalog, ui, bridge, memory, ...overrides });
  const proactive = createProactiveStore({
    connection,
    ui,
    openJarvis: () => {
      ui.getState().setView("chat");
      void chat.getState().openSession("jarvis-proactive");
    },
  });
  const startAll = () => {
    const stops = [
      catalog.getState().start(),
      sessions.getState().start(),
      chat.getState().start(),
      proactive.getState().start(),
    ];
    return () => stops.forEach((stop) => stop());
  };
  const images = createImageLoader(bridge);
  return { connection, ui, bridge, images, catalog, sessions, chat, proactive, startAll };
}

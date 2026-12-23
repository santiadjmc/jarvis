import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "@/App";
import { pairingCommand, parseTelegramStatus, telegramState } from "@/lib/telegram";
import { DEFAULT_PREFS, type PrefsStorage } from "@/lib/prefs";
import { createConnectionStore } from "@/state/connectionStore";
import { createUiStore } from "@/state/uiStore";
import { createFakeBridge } from "@/test/fakeBridge";
import { screenReplies, type ScreenFixtures } from "@/test/screenReplies";

async function mount(
  connected: Record<string, unknown> = { autonomy: "ask", admin: true },
  fixtures: ScreenFixtures = {},
) {
  const fake = createFakeBridge({
    stored: { url: "ws://nas:3000/ws", hasKey: true },
    autoReply: screenReplies(fixtures),
  });
  const storage: PrefsStorage = { load: async () => DEFAULT_PREFS, save: async () => undefined };
  const connection = createConnectionStore(fake.bridge);
  const ui = createUiStore(storage);
  render(<App connection={connection} ui={ui} bridge={fake.bridge} />);
  await waitFor(() => expect(fake.requests).toHaveLength(1));
  act(() => fake.open(connected));
  await screen.findByLabelText("Message");
  fireEvent.click(screen.getByRole("button", { name: /^Settings/ }));
  return fake;
}

const telegramSets = (fake: Awaited<ReturnType<typeof mount>>) =>
  fake
    .sentFrames()
    .filter((f) => f.type === "config" && f.key === "telegram" && f.action === "set");

describe("telegram settings", () => {
  it("explains how to add a bot token when none is set", async () => {
    await mount(undefined, { telegram: { tokenSet: false, enabled: false } });
    expect(await screen.findByText("No bot token")).toBeInTheDocument();
    expect(screen.getByText(/TELEGRAM_BOT_TOKEN/)).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: /Talk to Jarvis/ })).not.toBeInTheDocument();
  });

  it("shows the pairing command while no chat is paired", async () => {
    await mount(undefined, {
      telegram: {
        tokenSet: true,
        enabled: true,
        running: true,
        paired: false,
        botUsername: "jarvis_bot",
        pairingCode: "ABCD2345",
      },
    });
    expect(await screen.findByText("Waiting to pair")).toBeInTheDocument();
    expect(screen.getByText("/start ABCD-2345")).toBeInTheDocument();
    expect(screen.getByText(/@jarvis_bot/)).toBeInTheDocument();
  });

  it("shows the paired chat and lets the owner unpair", async () => {
    const fake = await mount(undefined, {
      telegram: { tokenSet: true, enabled: true, running: true, paired: true, ownerChatId: "42" },
    });
    expect(await screen.findByText(/Paired with chat 42/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Unpair" }));
    await waitFor(() => expect(telegramSets(fake)).toHaveLength(1));
    expect(telegramSets(fake)[0]).toMatchObject({ value: { action: "unpair" } });
  });

  it("sends voice reply and alert toggles to the server", async () => {
    const fake = await mount(undefined, {
      telegram: {
        tokenSet: true,
        enabled: true,
        running: true,
        paired: true,
        ownerChatId: "42",
        voiceReplies: false,
        alerts: true,
      },
    });
    const voice = await screen.findByRole("switch", { name: "Voice note replies" });
    fireEvent.click(voice);
    await waitFor(() => expect(voice).toHaveAttribute("aria-checked", "true"));
    expect(telegramSets(fake)[0]).toMatchObject({ value: { voiceReplies: true } });
    const alerts = screen.getByRole("switch", { name: "Send alerts to Telegram" });
    fireEvent.click(alerts);
    await waitFor(() => expect(alerts).toHaveAttribute("aria-checked", "false"));
    expect(telegramSets(fake)[1]).toMatchObject({ value: { alerts: false } });
  });

  it("stays hidden for keys that are not admin", async () => {
    const fake = await mount({ autonomy: "ask", admin: false });
    await screen.findByRole("heading", { name: "Voice" });
    expect(screen.queryByRole("heading", { name: "Telegram" })).not.toBeInTheDocument();
    expect(
      fake.sentFrames().filter((f) => f.type === "config" && f.key === "telegram"),
    ).toHaveLength(0);
  });

  it("parses and describes the server status", () => {
    expect(parseTelegramStatus(null)).toBeNull();
    expect(parseTelegramStatus({ tokenSet: "yes" })).toBeNull();
    const status = parseTelegramStatus({
      tokenSet: true,
      enabled: true,
      running: true,
      paired: true,
    });
    expect(status).not.toBeNull();
    expect(telegramState(status!)).toEqual({ tone: "success", label: "Paired" });
    expect(telegramState({ ...status!, paired: false }).label).toBe("Waiting to pair");
    expect(telegramState({ ...status!, running: false, lastError: "Unauthorized" }).tone).toBe(
      "danger",
    );
    expect(pairingCommand("ABCD2345")).toBe("/start ABCD-2345");
  });
});

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "./App";
import { createConnectionStore } from "@/state/connectionStore";
import { createUiStore } from "@/state/uiStore";
import { DEFAULT_PREFS, type PrefsStorage } from "@/lib/prefs";
import { createFakeBridge, type FakeOptions } from "@/test/fakeBridge";
import { createFakeDesktop } from "@/test/fakeDesktop";

function mount(options: FakeOptions = {}) {
  const fake = createFakeBridge(options);
  const storage: PrefsStorage = { load: async () => DEFAULT_PREFS, save: async () => undefined };
  const connection = createConnectionStore(fake.bridge);
  const ui = createUiStore(storage);
  render(<App connection={connection} ui={ui} bridge={fake.bridge} />);
  return { fake, connection, ui };
}

describe("App", () => {
  it("shows the setup screen on first run and validates the form", async () => {
    const { fake } = mount();
    expect(
      await screen.findByRole("heading", { name: "Connect to your server" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(screen.getByText("Enter the address of your server.")).toBeInTheDocument();
    expect(screen.getByText("Paste your API key.")).toBeInTheDocument();
    expect(fake.mocks.connect).not.toHaveBeenCalled();
  });

  it("connects from the form, shows the home screen and reports server info", async () => {
    const { fake } = mount();
    await screen.findByRole("heading", { name: "Connect to your server" });
    fireEvent.change(screen.getByLabelText("Server address"), { target: { value: "nas:3000" } });
    fireEvent.click(screen.getByRole("switch", { name: "Allow insecure LAN" }));
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "jvs_key" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(fake.requests).toHaveLength(1));
    expect(fake.requests[0]).toEqual({
      url: "http://nas:3000",
      key: "jvs_key",
      retryInitial: false,
    });
    act(() => fake.open());
    expect(await screen.findByLabelText("Message")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    expect(
      await screen.findByRole("heading", { name: /^Good (morning|afternoon|evening)|Still up$/ }),
    ).toBeInTheDocument();
    expect(screen.getByText("voice")).toBeInTheDocument();
    expect(screen.getByText("nas:3000")).toBeInTheDocument();
    expect(screen.getAllByText("Connected").length).toBeGreaterThan(0);
  });

  it("shows a plain-language error for a rejected key and keeps the form", async () => {
    const { fake } = mount();
    await screen.findByRole("heading", { name: "Connect to your server" });
    fireEvent.change(screen.getByLabelText("Server address"), { target: { value: "nas:3000" } });
    fireEvent.click(screen.getByRole("switch", { name: "Allow insecure LAN" }));
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(fake.requests).toHaveLength(1));
    act(() => {
      fake.emitStatus({ state: "open" });
      fake.emitStatus({ state: "closed", code: 4003, reason: "Invalid API key" });
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("That key was not accepted");
    expect(screen.getByLabelText("Server address")).toHaveValue("http://nas:3000");
  });

  it("auto-connects on launch when a server is saved", async () => {
    const { fake } = mount({ stored: { url: "ws://nas:3000/ws", hasKey: true } });
    expect(await screen.findByText("to nas:3000")).toBeInTheDocument();
    await waitFor(() => expect(fake.requests).toEqual([{ retryInitial: true }]));
    act(() => fake.open());
    expect(await screen.findByLabelText("Message")).toBeInTheDocument();
    expect(document.documentElement.dataset.perf).toBe("lite");
  });

  it("keeps the tray icon in step with the connection and follows tray navigation", async () => {
    const desktop = createFakeDesktop();
    const { fake } = mount({
      stored: { url: "ws://nas:3000/ws", hasKey: true },
      desktop: desktop.api,
    });
    await waitFor(() => expect(desktop.trayStates).toContain("connecting"));
    act(() => fake.open());
    await screen.findByLabelText("Message");
    await waitFor(() => expect(desktop.trayStates.at(-1)).toBe("idle"));
    act(() => desktop.emitNavigate("settings"));
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeInTheDocument();
    act(() => desktop.emitNavigate("presence"));
    expect(await screen.findByRole("region", { name: "Presence" })).toBeInTheDocument();
    act(() => desktop.emitNavigate("not-a-view"));
    expect(screen.getByRole("region", { name: "Presence" })).toBeInTheDocument();
    act(() =>
      fake.emitStatus({ state: "reconnecting", attempt: 1, delayMs: 500, willReconnect: true }),
    );
    await waitFor(() => expect(desktop.trayStates.at(-1)).toBe("connecting"));
  });
});

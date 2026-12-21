import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { App } from "@/App";
import { releaseNotesUrl, type UpdaterApi } from "@/lib/updater";
import { DEFAULT_PREFS, type PrefsStorage } from "@/lib/prefs";
import { createConnectionStore } from "@/state/connectionStore";
import { createUiStore } from "@/state/uiStore";
import { createFakeBridge } from "@/test/fakeBridge";
import { screenReplies } from "@/test/screenReplies";

async function mount(updater?: Partial<UpdaterApi>) {
  const fake = createFakeBridge({
    stored: { url: "ws://nas:3000/ws", hasKey: true },
    autoReply: screenReplies({}),
    updater,
  });
  const storage: PrefsStorage = { load: async () => DEFAULT_PREFS, save: async () => undefined };
  const connection = createConnectionStore(fake.bridge);
  const ui = createUiStore(storage);
  render(<App connection={connection} ui={ui} bridge={fake.bridge} />);
  await waitFor(() => expect(fake.requests).toHaveLength(1));
  act(() => fake.open());
  await screen.findByLabelText("Message");
  fireEvent.click(screen.getByRole("button", { name: /^Settings/ }));
  await screen.findByRole("heading", { name: "About" });
  return fake;
}

describe("about", () => {
  it("shows the version and a release notes link even without an updater", async () => {
    const fake = await mount();
    expect(await screen.findByText(/Jarvis desktop/)).toBeInTheDocument();
    expect(screen.getByText(/does not update itself/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Release notes" }));
    await waitFor(() => expect(fake.opened).toHaveLength(1));
    expect(fake.opened[0]).toMatch(/^https:\/\/github\.com\/santiadjmc\/jarvis\/releases/);
  });

  it("hides the update controls when the build has no updater", async () => {
    const check = vi.fn(async () => null);
    await mount({ status: async () => ({ enabled: false, canInstall: false }), check });
    await screen.findByText(/does not update itself/);
    expect(screen.queryByRole("button", { name: "Check for updates" })).not.toBeInTheDocument();
    expect(check).not.toHaveBeenCalled();
  });

  it("shows the update controls when the build has an updater", async () => {
    await mount({ status: async () => ({ enabled: true, canInstall: true }) });
    expect(await screen.findByRole("button", { name: "Check for updates" })).toBeInTheDocument();
    expect(screen.queryByText(/does not update itself/)).not.toBeInTheDocument();
  });

  it("says when you are up to date", async () => {
    await mount({
      status: async () => ({ enabled: true, canInstall: true }),
      check: async () => null,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Check for updates" }));
    expect(await screen.findByText("You are on the latest version.")).toBeInTheDocument();
  });

  it("offers an update, shows its notes and installs it", async () => {
    const install = vi.fn(async () => undefined);
    await mount({
      status: async () => ({ enabled: true, canInstall: true }),
      check: async () => ({
        version: "0.2.0",
        currentVersion: "0.1.0",
        notes: "Faster startup",
        date: null,
      }),
      install,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Check for updates" }));
    expect(await screen.findByText("Version 0.2.0 is available")).toBeInTheDocument();
    expect(screen.getByText("Faster startup")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Install and restart" }));
    await waitFor(() => expect(install).toHaveBeenCalledTimes(1));
  });

  it("points a package install at the releases page instead of installing", async () => {
    const install = vi.fn(async () => undefined);
    const fake = await mount({
      status: async () => ({ enabled: true, canInstall: false }),
      check: async () => ({
        version: "0.2.0",
        currentVersion: "0.1.0",
        notes: null,
        date: null,
      }),
      install,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Check for updates" }));
    fireEvent.click(await screen.findByRole("button", { name: "Download version 0.2.0" }));
    await waitFor(() => expect(fake.opened).toContain(releaseNotesUrl("0.2.0")));
    expect(install).not.toHaveBeenCalled();
  });

  it("reports a failed check", async () => {
    await mount({
      status: async () => ({ enabled: true, canInstall: true }),
      check: async () => {
        throw { code: "updater_failed", message: "Could not reach the update server" };
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Check for updates" }));
    expect(await screen.findByText("Could not reach the update server")).toBeInTheDocument();
  });

  it("builds the release notes link for a version", () => {
    expect(releaseNotesUrl("0.3.1")).toBe(
      "https://github.com/santiadjmc/jarvis/releases/tag/v0.3.1",
    );
    expect(releaseNotesUrl("v0.3.1")).toBe(releaseNotesUrl("0.3.1"));
    expect(releaseNotesUrl(null)).toBe("https://github.com/santiadjmc/jarvis/releases");
  });
});

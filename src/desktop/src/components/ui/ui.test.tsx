import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Button, Dialog, Icon, Input, Kbd, Loader, Panel, StatusPill } from "@/components/ui";

describe("base components", () => {
  it("renders a button that reports clicks and blocks them while loading", () => {
    const onClick = vi.fn();
    const { rerender } = render(<Button onClick={onClick}>Save</Button>);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onClick).toHaveBeenCalledTimes(1);
    rerender(
      <Button onClick={onClick} loading>
        Save
      </Button>,
    );
    const busy = screen.getByRole("button", { name: "Save" });
    expect(busy).toBeDisabled();
    expect(busy).toHaveAttribute("aria-busy", "true");
  });

  it("links an input to its label and shows errors accessibly", () => {
    render(<Input label="Server address" error="Enter the address of your server." />);
    const input = screen.getByLabelText("Server address");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("Enter the address");
  });

  it("hides secret values until revealed", () => {
    render(<Input label="API key" secret defaultValue="jvs_abc" />);
    const input = screen.getByLabelText("API key");
    expect(input).toHaveAttribute("type", "password");
    fireEvent.click(screen.getByRole("button", { name: "Show value" }));
    expect(input).toHaveAttribute("type", "text");
  });

  it("renders panels, pills, keys, icons and loaders", () => {
    render(
      <>
        <Panel title="Server">content</Panel>
        <StatusPill tone="success">Connected</StatusPill>
        <Kbd>Ctrl</Kbd>
        <Icon name="check" label="done" />
        <Loader title="Connecting" detail="to nas" />
      </>,
    );
    expect(screen.getByRole("heading", { name: "Server" })).toBeInTheDocument();
    expect(screen.getByText("Connected")).toBeInTheDocument();
    expect(screen.getByText("Ctrl").tagName).toBe("KBD");
    expect(screen.getByRole("img", { name: "done" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Connecting");
  });

  it("closes a dialog with Escape and the close button", () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <Dialog open title="Settings" onClose={onClose}>
        <button type="button">Inside</button>
      </Dialog>,
    );
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(2);
    rerender(
      <Dialog open={false} title="Settings" onClose={onClose}>
        x
      </Dialog>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

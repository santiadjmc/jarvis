import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

vi.stubGlobal(
  "URL",
  Object.assign(URL, { createObjectURL: () => "blob:preview", revokeObjectURL: () => undefined }),
);

HTMLCanvasElement.prototype.getContext = () => null;

afterEach(() => {
  cleanup();
});

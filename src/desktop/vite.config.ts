import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  resolve: {
    alias: [
      { find: /^zod$/, replacement: fileURLToPath(import.meta.resolve("zod")) },
      { find: /^ws$/, replacement: here("./src/shims/ws.ts") },
      { find: /^@shared\//, replacement: here("../shared/") },
      { find: /^@\//, replacement: here("./src/") },
    ],
  },
  server: {
    port: 1420,
    strictPort: true,
    fs: { allow: [here("../..")] },
    watch: { ignored: ["**/src-tauri/**"] },
  },
  build: {
    target: "es2022",
    sourcemap: false,
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
    css: false,
  },
});

import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { recordBundle } from "./scripts/record-bundle.mjs";

export default defineConfig({
  plugins: [react(), recordBundle()],
  clearScreen: false,
  // The port is fixed because src-tauri/tauri.conf.json names it.
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  // WebView2 keeps itself up to date, so only recent browsers matter.
  // Everything stays a file: the window's rules allow no addresses that hold their own content.
  build: { target: "es2024", assetsInlineLimit: 0 },
  test: {
    environment: "jsdom",
    include: ["{src,scripts,e2e/windows}/**/*.test.{ts,tsx}"],
    setupFiles: ["src/test-setup.ts"],
    // No test takes a second on a computer with little to do. This is for one that is many times
    // slower, as `src/test-patience.ts` is.
    testTimeout: 60_000,
  },
});

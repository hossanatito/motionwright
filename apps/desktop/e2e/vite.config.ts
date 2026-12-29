// Builds the page of these tests as the app itself is built, and serves it. That way the tests can
// run while `tauri dev` is open.
import { defineConfig, mergeConfig } from "vite";
import own from "../vite.config.ts";

export default mergeConfig(
  own,
  defineConfig({
    build: {
      outDir: "node_modules/.e2e",
      emptyOutDir: true,
      reportCompressedSize: false,
      rolldownOptions: { input: "e2e/window.html" },
    },
  }),
);

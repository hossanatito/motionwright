import { defineConfig } from "vite";

export default defineConfig({
  root: import.meta.dirname,
  // `public/material` is large and is served by the program, which can send parts of a file.
  publicDir: false,
  // GitHub sets this to the commit it builds.
  define: { __BUILD__: JSON.stringify(process.env.GITHUB_SHA ?? "local") },
  // The click tap must stay a file: the window's policy does not allow scripts written into an address.
  build: { target: "chrome120", assetsInlineLimit: 0, outDir: "dist", emptyOutDir: true },
});

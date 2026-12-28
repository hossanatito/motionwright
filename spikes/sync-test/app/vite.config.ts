import { defineConfig } from "vite";

export default defineConfig({
  root: import.meta.dirname,
  // `public/material` is large and is served by the program, which can send parts of a file.
  publicDir: false,
  build: { target: "chrome120", outDir: "dist", emptyOutDir: true },
});

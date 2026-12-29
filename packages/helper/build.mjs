import { fileURLToPath } from "node:url";
import { build } from "esbuild";

await build({
  absWorkingDir: fileURLToPath(new URL(".", import.meta.url)),
  entryPoints: ["src/main.ts"],
  outfile: "dist/helper.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // Engines are packages of their own, loaded when they are first needed.
  external: ["@motionwright/engine-*"],
  logLevel: "warning",
});

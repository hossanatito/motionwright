import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = fileURLToPath(new URL(".", import.meta.url));
const { metafile } = await build({
  absWorkingDir: here,
  metafile: true,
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

// What of others is in the bundle, for the app's third-party notices.
const [{ inputs }] = Object.values(metafile.outputs);
const bundled = Object.keys(inputs).filter(
  (file) => inputs[file].bytesInOutput > 0 && file.includes("node_modules"),
);
await writeFile(`${here}dist/bundled.json`, `${JSON.stringify(bundled.sort())}\n`);

// Builds the plugin into a folder that needs nothing else: `node build.mjs <folder>`. The packages
// it uses are bundled into one file, so there is no node_modules inside it and no browser.
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { ASSETS } from "./src/assets.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const out = resolve(process.argv[2] ?? join(here, "dist"));

await rm(out, { recursive: true, force: true });
// `src/assets.ts` and `src/create.ts` look beside the folder of the code, here as in the source.
await build({
  absWorkingDir: here,
  entryPoints: ["src/index.ts"],
  outfile: join(out, "lib/index.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // Some of what is bundled is older and calls `require`, which a module does not have.
  banner: {
    js: 'import { createRequire as requireFrom } from "node:module"; const require = requireFrom(import.meta.url);',
  },
  // Puppeteer needs these only to download a browser, which the app never lets it do.
  external: ["proxy-agent", "yauzl"],
  logLevel: "warning",
});
await cp(join(here, "templates"), join(out, "templates"), { recursive: true });
await mkdir(join(out, "assets"));
for (const [name, read] of Object.entries(ASSETS)) {
  await writeFile(join(out, "assets", name), await read());
}

const { name, version, license, type } = JSON.parse(await readFile(join(here, "package.json")));
const built = { name, version, license, private: true, type, exports: { ".": "./lib/index.js" } };
await writeFile(join(out, "package.json"), `${JSON.stringify(built, null, 2)}\n`);

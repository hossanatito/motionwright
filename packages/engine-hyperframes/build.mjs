// Builds the plugin into a folder that needs nothing else: `node build.mjs <folder>`. The packages
// it uses are bundled into one file, so there is no node_modules inside it and no browser.
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findFontLicences, findLicences } from "./licences.mjs";
import { ASSETS } from "./src/assets.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const out = resolve(process.argv[2] ?? join(here, "dist"));

await rm(out, { recursive: true, force: true });
// `src/assets.ts` and `src/create.ts` look beside the folder of the code, here as in the source.
const { metafile } = await build({
  absWorkingDir: here,
  entryPoints: ["src/index.ts"],
  outfile: join(out, "lib/index.js"),
  bundle: true,
  metafile: true,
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

// What is really in the plugin, for the app's own list of licences.
const [{ inputs }] = Object.values(metafile.outputs);
const licences = await findLicences({
  here,
  // Some files are looked at and then left out.
  inputs: Object.keys(inputs).filter((file) => inputs[file].bytesInOutput > 0),
  runtime: await ASSETS["hyperframes.js"](),
});
await writeFile(join(out, "licences.json"), `${JSON.stringify(licences, null, 2)}\n`);
// The app ships the fonts beside the plugin, and gives their folder as `fontsDir`.
const fontLicences = await findFontLicences(join(here, "fonts"));
await writeFile(join(out, "font-licences.json"), `${JSON.stringify(fontLicences, null, 2)}\n`);

const { name, version, license, type } = JSON.parse(await readFile(join(here, "package.json")));
const built = { name, version, license, private: true, type, exports: { ".": "./lib/index.js" } };
await writeFile(join(out, "package.json"), `${JSON.stringify(built, null, 2)}\n`);

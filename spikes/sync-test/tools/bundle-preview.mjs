// Makes the two preview pages. Each is a folder that loads nothing from outside
// itself. Fonts are written into the page, because a sandboxed page has no origin
// of its own and may not load font files from the address it came from.

import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

import { build } from "esbuild";

import { FONT_FOLDER, ROOT, isMain, readOptions } from "./lib.mjs";

const require = createRequire(import.meta.url);
const HYPERFRAMES = path.join(ROOT, "graphics", "hyperframes");
const REMOTION = path.join(ROOT, "graphics", "remotion", "src");
const COMPOSITION_FONTS = ["inter-latin-700-normal.woff2", "inter-latin-900-normal.woff2"];
const RUNTIME = "hyperframe.runtime.iife.js";

const bundle = (options) =>
  build({ bundle: true, format: "iife", target: "chrome120", minify: true, legalComments: "inline", logLevel: "warning", ...options });

/** Copies the HyperFrames composition to `folder` with everything it loads, at the asked length. */
export async function prepareComposition(folder, seconds) {
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  const page = (await readFile(path.join(HYPERFRAMES, "index.html"), "utf8")).replaceAll("__SECONDS__", String(seconds));
  await Promise.all([
    writeFile(path.join(folder, "index.html"), page),
    copyFile(path.join(path.dirname(require.resolve("gsap/package.json")), "dist", "gsap.min.js"), path.join(folder, "gsap.min.js")),
    ...COMPOSITION_FONTS.map((font) => copyFile(path.join(FONT_FOLDER, font), path.join(folder, font))),
    bundle({
      stdin: {
        contents: `export { FPS, MARKERS } from "./layout.js"; export { drawMarker } from "./marker.js";`,
        resolveDir: path.join(ROOT, "graphics", "shared"),
      },
      globalName: "syncTest",
      outfile: path.join(folder, "shared.js"),
    }),
  ]);
}

async function bundleHyperframes(folder, seconds) {
  await prepareComposition(folder, seconds);
  await copyFile(
    path.join(path.dirname(require.resolve("@hyperframes/core/package.json")), "dist", RUNTIME),
    path.join(folder, RUNTIME),
  );
  await bundle({ entryPoints: [path.join(HYPERFRAMES, "preview.js")], outfile: path.join(folder, "follow.js") });

  const file = path.join(folder, "index.html");
  let page = await readFile(file, "utf8");
  for (const font of COMPOSITION_FONTS) {
    const bytes = await readFile(path.join(folder, font));
    page = page.replace(`url("${font}")`, `url("data:font/woff2;base64,${bytes.toString("base64")}")`);
    await rm(path.join(folder, font));
  }
  page = page.replace("</body>", `  <script src="${RUNTIME}"></script>\n    <script src="follow.js"></script>\n  </body>`);
  await writeFile(file, page);
}

async function bundleRemotion(folder, seconds) {
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  await bundle({
    entryPoints: [path.join(REMOTION, "preview.tsx")],
    outfile: path.join(folder, "preview.js"),
    jsx: "automatic",
    loader: { ".woff2": "dataurl" },
    define: { PREVIEW_SECONDS: String(seconds), "process.env.NODE_ENV": '"production"' },
  });
  await writeFile(
    path.join(folder, "index.html"),
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Sync test: Remotion</title>
    <style>
      html,
      body {
        margin: 0;
        overflow: hidden;
      }
    </style>
  </head>
  <body>
    <div id="root"></div>
    <script src="preview.js"></script>
  </body>
</html>
`,
  );
}

export async function bundlePreviews({ seconds, out }) {
  await Promise.all([
    bundleHyperframes(path.join(out, "preview", "hyperframes"), seconds),
    bundleRemotion(path.join(out, "preview", "remotion"), seconds),
  ]);
}

if (isMain(import.meta.url)) await bundlePreviews(readOptions());

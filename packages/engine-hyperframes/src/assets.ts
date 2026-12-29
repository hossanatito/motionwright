import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire, stripTypeScriptTypes } from "node:module";

/** The files a page needs besides the graphic's own, and where the source tree has them. */
export const ASSETS = {
  "hyperframes.js": () => fromPackage("@hyperframes/core/runtime"),
  "start.js": () => readFile(new URL("../page/start.js", import.meta.url), "utf8"),
  "preview.js": () => readFile(new URL("../page/preview.js", import.meta.url), "utf8"),
  // Written so that dropping its types leaves plain browser JavaScript. It waits for the browser to
  // paint, while the page's own animation frames come only when a frame is drawn: see start.js.
  "follow-page.js": async () =>
    "const { requestAnimationFrame } = window.motionwright.browser;\n" +
    stripTypeScriptTypes(await fromPackage("@motionwright/engine-api/follow-page")),
};

/** The built plugin has them all in one folder, put there by build.mjs. */
const built = new URL("../assets/", import.meta.url);

export function readAsset(name: keyof typeof ASSETS): Promise<string> {
  return existsSync(built) ? readFile(new URL(name, built), "utf8") : ASSETS[name]();
}

function fromPackage(file: string): Promise<string> {
  return readFile(createRequire(import.meta.url).resolve(file), "utf8");
}

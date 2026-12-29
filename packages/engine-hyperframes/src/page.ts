import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import type { EngineContext, GraphicTarget } from "@motionwright/engine-api";
import { readAsset } from "./assets.ts";
import { GraphicFault } from "./problems.ts";

/** The page to open in a folder made by `buildPage`. */
export const ENTRY = "index.html";

/** Where a page keeps what the plugin adds to the graphic's own files. */
const ADDED = "motionwright";

/** What a page is made from. `describe` has no project, and uses the defaults. */
export type PageTarget = Pick<GraphicTarget, "folder" | "values" | "size" | "frameRate"> & {
  projectFolder?: string;
};

/**
 * Copies a graphic into a new folder in `parent`, with everything its page loads. The same page is
 * previewed and rendered; `follow` adds what a preview needs to follow the editor.
 */
export async function buildPage(
  ctx: EngineContext,
  parent: string,
  target: PageTarget,
  { follow = false } = {},
): Promise<string> {
  const source = join(target.folder, "src");
  if (!(await fileInside(source, ENTRY))) {
    const message = "The graphic's page, src/index.html, is missing.";
    throw new GraphicFault({ kind: "graphic", message });
  }
  const root = await mkdtemp(join(parent, "page-"));
  await cp(source, root, { recursive: true });
  const added = join(root, ADDED);
  await mkdir(added, { recursive: true });

  const { values, size, frameRate } = target;
  const pictures = await copyPictures(target, added);
  await writeFile(
    join(added, "target.js"),
    `window.motionwright = ${JSON.stringify({ values, pictures, size, frameRate })};`,
  );
  const scripts = ["target.js", "start.js", "hyperframes.js"];
  const tags = scripts.map((name) => `<script src="${ADDED}/${name}"></script>`);
  for (const name of ["start.js", "hyperframes.js"] as const) {
    await writeFile(join(added, name), await readAsset(name));
  }
  await writeFile(join(root, "gsap.min.js"), await readAsset("gsap.min.js"));

  if ((await readdir(ctx.fontsDir)).includes("fonts.css")) {
    await cp(ctx.fontsDir, join(added, "fonts"), { recursive: true });
    tags.push(`<link rel="stylesheet" href="${ADDED}/fonts/fonts.css">`);
  }
  if (follow) {
    for (const name of ["preview.js", "follow-page.js"] as const) {
      await writeFile(join(added, name), await readAsset(name));
    }
    tags.push(`<script type="module" src="${ADDED}/preview.js"></script>`);
  }

  // Browsers take tags ahead of <html> as the start of its head, so this needs no reading of the
  // source and comes before all its scripts. On one line, so that line numbers stay right.
  // Chrome would ask for an icon if none were named.
  const start = `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">${tags.join("")}`;
  const page = await readFile(join(root, ENTRY), "utf8");
  await writeFile(join(root, ENTRY), start + page.replace(/^\uFEFF/, ""));
  return root;
}

/**
 * Copies the file each value names, if it names one, and gives the copies' paths by setting id.
 * Only the page knows which settings are pictures; it ignores the copies of any others.
 */
async function copyPictures(
  { folder, projectFolder, values }: PageTarget,
  added: string,
): Promise<Record<string, string>> {
  const pictures: Record<string, string> = {};
  await mkdir(join(added, "pictures"), { recursive: true });
  for (const [id, value] of Object.entries(values)) {
    if (typeof value !== "string" || value === "") continue;
    const base = value.startsWith("media/") ? projectFolder : folder;
    const file = base && (await fileInside(base, value));
    if (!file) continue;
    // Named anew, as a name from the user's disk need not work in a web address.
    const [extension = ""] =
      extname(file)
        .toLowerCase()
        .match(/^\.[a-z0-9]+$/) ?? [];
    const copy = `pictures/${Object.keys(pictures).length}${extension}`;
    await copyFile(file, join(added, copy));
    pictures[id] = `${ADDED}/${copy}`;
  }
  return pictures;
}

/** The full path of an existing file, or nothing if there is none or it is outside `base`. */
async function fileInside(base: string, path: string): Promise<string | undefined> {
  const file = resolve(base, path);
  if (!file.startsWith(resolve(base) + sep)) return undefined;
  const found = await stat(file).catch(() => undefined);
  return found?.isFile() ? file : undefined;
}

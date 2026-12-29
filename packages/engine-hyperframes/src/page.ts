import {
  copyFile,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import type { EngineContext, GraphicTarget } from "@motionwright/engine-api";
import { readAsset } from "./assets.ts";
import { GraphicFault } from "./problems.ts";

/** The page to open in a folder filled by `buildPage`. */
export const ENTRY = "index.html";

/** Where a page keeps what the plugin adds to the graphic's own files. */
export const ADDED = "motionwright";

/** What a page is made from. `describe` has no project, and uses the defaults. */
export type PageTarget = Pick<GraphicTarget, "folder" | "values" | "size" | "frameRate"> & {
  projectFolder?: string;
};

/**
 * Fills the folder `root` with a copy of a graphic and everything its page loads. The same page is
 * previewed and rendered; `follow` adds what a preview needs to follow the editor.
 */
export async function buildPage(
  ctx: EngineContext,
  root: string,
  target: PageTarget,
  { follow = false } = {},
): Promise<void> {
  await copySource(target.folder, root);
  if (!(await fileInside(root, ENTRY))) {
    const message = "The graphic's page, src/index.html, is missing.";
    throw new GraphicFault({ kind: "graphic", message });
  }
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
  await writeFile(join(root, ENTRY), withOpenScripts(start + page.replace(/^\uFEFF/, "")));
}

/**
 * Marks the script tags of a page so that it may know what goes wrong in the files they name. A
 * page without an address of its own is otherwise told no more than "Script error.". What is in
 * comments, and in the scripts themselves, stays as it is.
 */
function withOpenScripts(page: string): string {
  const starts = /<!--|<script(?=[\s/>])/gi;
  let marked = "";
  let done = 0;
  for (let start = starts.exec(page); start; start = starts.exec(page)) {
    const isScript = start[0] !== "<!--";
    if (isScript) {
      marked += `${page.slice(done, starts.lastIndex)} crossorigin`;
      done = starts.lastIndex;
    }
    const end = isScript ? /<\/script/gi : /-->/g;
    end.lastIndex = starts.lastIndex;
    // One that never ends goes on to the end of the page.
    if (!end.test(page)) break;
    starts.lastIndex = end.lastIndex;
  }
  return marked + page.slice(done);
}

/**
 * Copies a graphic's source, and refuses links in it. A graphic can come from someone else, and
 * through a link its page could read any file on this computer.
 */
async function copySource(folder: string, root: string): Promise<void> {
  const source = join(folder, "src");
  if (!(await lstat(source).catch(() => undefined))) return;
  await cp(source, root, {
    recursive: true,
    async filter(path) {
      // On Windows this is also true of a junction.
      if (!(await lstat(path)).isSymbolicLink()) return true;
      const name = relative(folder, path).split(sep).join("/");
      const message = `"${name}" is a link to another place on the disk. Put a copy of it there instead.`;
      throw new GraphicFault({ kind: "graphic", message }, name);
    },
  });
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

/**
 * The real path of an existing file, or nothing if there is none or it is outside `base`. Real, so
 * that no link leads out of it.
 */
export async function fileInside(base: string, path: string): Promise<string | undefined> {
  try {
    const [folder, file] = [await realpath(base), await realpath(resolve(base, path))];
    return file.startsWith(folder + sep) && (await stat(file)).isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}

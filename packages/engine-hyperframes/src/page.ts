import { copyFile, cp, lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import type { EngineContext, GraphicTarget } from "@motionwright/engine-api";
import { PAGE_PROBLEMS } from "@motionwright/engine-api/problems";
import { readAsset } from "./assets.ts";
import { fileInside } from "./files.ts";
import { faultOfOurs, GraphicFault, isPlainName } from "./problems.ts";

/** The page to open in a folder filled by `buildPage`. */
export const ENTRY = "index.html";

/** Where a page keeps what the plugin adds to the graphic's own files. */
export const ADDED = "motionwright";

/** How long a preview page waits before it loads itself again, in milliseconds, each time. */
const WAITS = [100, 300, 600, 900];
/** A page that is still there so long after that does not go, whatever holds it. */
const LEAVE_LIMIT = 5000;

/**
 * Loads a preview page again if one of these files does not come, and has the editor told if that
 * does not help. Chrome drops requests, also those to this computer, when its network changes.
 * Without this the page would say nothing, for ever. It stands in the page itself, ahead of all that
 * it looks after. `window.motionwrightFiles` tells preview.js of it.
 *
 * It counts in the address, which is still there after a load. If the graphic has changed that, the
 * browser says all the same that the page was loaded again, and then this was the last time. A
 * graphic may also have a `<base>`, so nothing here goes by an address that is not whole.
 */
const loadAgainWithout = (files: string[]) =>
  `<script>{
  const [files, waits, again] = [${JSON.stringify(files)}, ${JSON.stringify(WAITS)}, "#again-"];
  const [{ type } = {}] = performance.getEntriesByType("navigation");
  const { hash } = location;
  const tried = hash.startsWith(again) ? Number(hash.slice(again.length)) : type === "reload" ? waits.length : 0;
  const state = { isLeaving: false, hasSpoken: false, lacksStyle: false };
  window.motionwrightFiles = state;
  const giveUp = () => {
    if (state.hasSpoken) return;
    state.hasSpoken = true;
    parent.postMessage({ mw: 1, type: "problem", message: ${JSON.stringify(PAGE_PROBLEMS.tooBusy)} }, "*");
  };
  addEventListener("error", ({ target }) => {
    const { localName } = target;
    if (localName !== "script" && localName !== "link") return;
    if (!files.includes(target.getAttribute(localName === "script" ? "src" : "href"))) return;
    if (tried in waits) {
      if (state.isLeaving) return;
      state.isLeaving = true;
      setTimeout(() => {
        location.replace(new URL(again + (tried + 1), location.href));
        location.reload();
        setTimeout(giveUp, ${LEAVE_LIMIT});
      }, waits[tried]);
    } else if (localName === "script") giveUp();
    else state.lacksStyle = true;
  }, true);
}</script>`.replace(/\n */g, " ");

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
    throw faultOfOurs("The graphic's page, src/index.html, is missing.");
  }
  const added = join(root, ADDED);
  await mkdir(added, { recursive: true });

  const { values, size, frameRate } = target;
  const pictures = await copyPictures(target, added);
  await writeFile(
    join(added, "target.js"),
    `window.motionwright = ${JSON.stringify({ values, pictures, size, frameRate, says: PAGE_PROBLEMS })};`,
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
    const files = [...scripts, "preview.js", "fonts/fonts.css"].map((name) => `${ADDED}/${name}`);
    tags.unshift(loadAgainWithout(files));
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
      const say = (what: string) =>
        `${what} is a link to another place on the disk. Put a copy of it there instead.`;
      const problem = { severity: "error", message: say(`"${name}"`), file: name } as const;
      const told = isPlainName(name) ? problem.message : say("A file of this graphic");
      throw new GraphicFault(told, problem);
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

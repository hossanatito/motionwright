import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { EngineContext, GraphicProblem } from "@motionwright/engine-api";

/** Where pages seem to come from. Nothing listens there: browser.ts gives Chrome the files. */
export const ADDRESS = "http://graphic.localhost/";

/** The path in the page's folder that an address stands for. */
export function pathOf(url: string): string {
  const { pathname } = new URL(url);
  // Chrome leaves a bare % as it is, as in `50% off.png`, which `decodeURIComponent` refuses.
  const path = pathname.replace(/(%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
  return path.slice(1);
}

/** What page/start.js reports. */
export interface PageProblem {
  kind: "script" | "file" | "timer" | "picture" | "graphic";
  message: string;
  url?: string;
  line?: number;
}

/** A failure whose message is a sentence for the user. Its details are already in the log. */
export class PlainError extends Error {}

/**
 * Any other failure is what a tool or the disk said, which is for the log and not for the user.
 * `failed` is the sentence for one that the user can do nothing about.
 */
export function inPlainWords(
  ctx: EngineContext,
  error: unknown,
  failed = "The graphic could not be drawn. The log says more.",
): Error {
  if (error instanceof PlainError) return error;
  const { code, stack } = Object(error) as NodeJS.ErrnoException;
  // Not even the error's name, as one that comes from a page has the name the page gave it.
  const isPlainCode = typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code);
  ctx.log(`The work failed: ${isPlainCode ? code : "an error without a code"}`);
  ctx.logGraphic(stack ?? String(error));
  const isFull = code === "ENOSPC" || code === "EDQUOT";
  return new PlainError(isFull ? "The disk is full. Make some room on it." : failed);
}

/** The graphic itself is what stopped the work, rather than Chrome or the machine. */
export class GraphicFault extends PlainError {
  readonly problem: GraphicProblem;

  /** `file` is where in the graphic's folder it is, if the page did not say. */
  constructor(problem: PageProblem, file?: string) {
    const found = toGraphicProblem(problem);
    const line = found.line ? `, line ${found.line}` : "";
    // The message goes to the user by itself.
    super(found.file ? `${found.message} (${found.file}${line})` : found.message);
    this.problem = file ? { ...found, file } : found;
  }
}

/** Says where a problem is in the graphic's own source, if it is there. */
export function toGraphicProblem({ kind, message, url, line }: PageProblem): GraphicProblem {
  // A picture or font that does not load leaves a gap; the rest of the graphic still works. What a
  // timer does may be of no concern to the picture.
  const severity = kind === "file" || kind === "timer" ? "warning" : "error";
  if (!url?.startsWith(ADDRESS)) {
    return { severity, message: url ? `${message} (${url})` : message };
  }
  const file = `src/${pathOf(url)}`;
  return { severity, message, file, ...(line ? { line } : {}) };
}

/** Turns what page/start.js found into the problems of the graphic in `folder`. */
export async function toGraphicProblems(
  found: PageProblem[],
  folder: string,
): Promise<GraphicProblem[]> {
  const problems: GraphicProblem[] = [];
  let gsap: GraphicProblem | undefined;
  for (const problem of found.map(toGraphicProblem)) {
    if (!(await asksForGsap(problem, folder))) problems.push(problem);
    // The line that uses it says more than the tag that failed to load it.
    else if (!gsap?.line) gsap = { file: "src/index.html", ...problem };
  }
  return gsap ? [{ ...gsap, severity: "error", message: NO_GSAP }, ...problems] : problems;
}

const NO_GSAP =
  "This graphic uses GSAP, which MotionWright does not have, as its licence does not allow it. " +
  "Move things with a CSS animation or with element.animate().";

/** Whether this is what comes of a page that relies on GSAP, as HyperFrames' own examples do. */
async function asksForGsap(
  { severity, message, file, line }: GraphicProblem,
  folder: string,
): Promise<boolean> {
  const names = (text = "") => /\bgsap\b/i.test(text);
  if (severity === "warning") return /\bgsap\b.*\.m?js/i.test(file ?? message);
  // HyperFrames gives the page an empty `gsap` until there is one, so the message need not name it.
  if (!/undefined|not defined|module specifier/.test(message)) return false;
  if (names(message) || !file || !line) return names(message);
  const source = await readFile(join(folder, file), "utf8").catch(() => "");
  return names(source.split("\n")[line - 1]);
}

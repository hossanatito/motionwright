import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { GraphicProblem } from "@motionwright/engine-api";

/** Where pages seem to come from. Nothing listens there: browser.ts gives Chrome the files. */
export const ADDRESS = "http://graphic.localhost/";

/** What page/start.js reports. */
export interface PageProblem {
  kind: "script" | "file" | "picture" | "graphic";
  message: string;
  url?: string;
  line?: number;
}

/** The graphic itself is what stopped the work, rather than Chrome or the machine. */
export class GraphicFault extends Error {
  readonly problem: GraphicProblem;

  constructor(problem: PageProblem) {
    super(problem.message);
    this.problem = toGraphicProblem(problem);
  }
}

/** Says where a problem is in the graphic's own source, if it is there. */
export function toGraphicProblem({ kind, message, url, line }: PageProblem): GraphicProblem {
  // A picture or font that does not load leaves a gap; the rest of the graphic still works.
  const severity = kind === "file" ? "warning" : "error";
  if (!url?.startsWith(ADDRESS)) {
    return { severity, message: url ? `${message} (${url})` : message };
  }
  const file = `src${decodeURI(new URL(url).pathname)}`;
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

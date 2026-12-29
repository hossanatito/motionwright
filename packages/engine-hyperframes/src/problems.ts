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

import { join } from "node:path";
import type {
  DescribeRequest,
  EngineContext,
  GraphicDescription,
  GraphicProblem,
} from "@motionwright/engine-api";
import { type GraphicPage, NO_ANSWER, withGraphic } from "./browser.ts";
import { runJob } from "./job.ts";
import { buildPage } from "./page.ts";
import { GraphicFault, toGraphicProblems } from "./problems.ts";
import { readSettings } from "./settings.ts";

/** Opens the graphic in Chrome and asks it, as only running its scripts tells how long it is. */
export async function describe(
  ctx: EngineContext,
  { folder, frameRate }: DescribeRequest,
): Promise<GraphicDescription> {
  const target = { folder, frameRate, values: {}, size: { width: 1920, height: 1080 } };
  return runJob(ctx, {}, async (job) => {
    try {
      const root = join(job.folder, "page");
      await buildPage(ctx, root, target);
      const found = await withGraphic(
        ctx,
        job,
        root,
        target,
        async ({ page, faults, patience }) => {
          const answers = page.evaluate(async () => {
            const { motionwright } = globalThis as unknown as GraphicPage;
            const { problems, length, variables, transition } = motionwright;
            return {
              problems,
              length: length(),
              variables: variables(),
              transition: await transition(),
            };
          });
          const waiting = { during: "telling about itself", late: () => NO_ANSWER };
          const said = await patience.wait(answers, waiting);
          const failed = await patience.wait(faults.all(), waiting);
          return { ...said, problems: [...failed.map(({ problem }) => problem), ...said.problems] };
        },
      );
      const { settings, problems } = readSettings(found.variables);
      problems.push(...(await toGraphicProblems(found.problems, folder)));
      if (found.transition) problems.push(noTransitions(found.transition));
      if (found.length >= 1) return { length: found.length, settings, problems };
      const message =
        "The graphic does not say how long it is. Give the element with data-composition-id a data-duration, in seconds.";
      return { settings, problems: [...problems, inPage(message)] };
    } catch (failure) {
      if (failure instanceof GraphicFault) return { settings: [], problems: [failure.problem] };
      throw failure;
    }
  });
}

function noTransitions(what: string): GraphicProblem {
  const message =
    `${what} has a CSS transition. Frames are drawn one by one and in any order, so a transition ` +
    "does not look the same each time. Use a CSS animation with @keyframes, or element.animate().";
  return { ...inPage(message), severity: "warning" };
}

function inPage(message: string): GraphicProblem {
  return { severity: "error", message, file: "src/index.html" };
}

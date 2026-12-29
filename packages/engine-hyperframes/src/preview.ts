import type { EngineContext, GraphicTarget, PreparedPreview } from "@motionwright/engine-api";
import { buildPage, ENTRY } from "./page.ts";

export async function preparePreview(
  ctx: EngineContext,
  target: GraphicTarget,
): Promise<PreparedPreview> {
  return { root: await buildPage(ctx, ctx.workDir, target, { follow: true }), entry: ENTRY };
}

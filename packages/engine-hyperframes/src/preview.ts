import type { EngineContext, GraphicTarget, PreparedPreview } from "@motionwright/engine-api";
import { discard, newFolder, retryLeftovers } from "./job.ts";
import { buildPage, ENTRY } from "./page.ts";
import { inPlainWords } from "./problems.ts";

export async function preparePreview(
  ctx: EngineContext,
  target: GraphicTarget,
): Promise<PreparedPreview> {
  retryLeftovers();
  const root = await newFolder(ctx, "page-");
  try {
    await buildPage(ctx, root, target, { follow: true });
  } catch (error) {
    await discard(root);
    throw inPlainWords(ctx, error);
  }
  return { root, entry: ENTRY };
}

import type { GraphicTarget } from "../../src/index.js";
import { plainEngine } from "../plain-engine/engine.js";
import { testBrokenEngine } from "./broken.js";

/** Has the right number of pixels, but room for twice as much. */
const bigger = <Target extends GraphicTarget>({ size, scale = 1, ...rest }: Target) => ({
  ...rest,
  size: { width: size.width * scale, height: size.height * scale },
});

testBrokenEngine("draws a bigger page", {
  render: (ctx, request, job) => plainEngine.render(ctx, bigger(request), job),
  still: (ctx, request, job) => plainEngine.still(ctx, bigger(request), job),
});

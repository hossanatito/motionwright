import { plainEngine } from "../plain-engine/engine.js";
import { testBrokenEngine } from "./broken.js";

testBrokenEngine("off-by-one range", {
  render: (ctx, request, job) =>
    plainEngine.render(ctx, { ...request, from: request.from + 1, to: request.to + 1 }, job),
});

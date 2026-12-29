import { plainEngine } from "../plain-engine/engine.js";
import { testBrokenEngine } from "./broken.js";

testBrokenEngine("ignores the scale", {
  render: (ctx, request, job) => plainEngine.render(ctx, { ...request, scale: 1 }, job),
});

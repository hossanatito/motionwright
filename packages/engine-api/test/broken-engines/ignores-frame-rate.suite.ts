import { plainEngine } from "../plain-engine/engine.js";
import { testBrokenEngine } from "./broken.js";

testBrokenEngine("ignores the frame rate", {
  render: (ctx, request, job) =>
    plainEngine.render(ctx, { ...request, frameRate: { num: 30, den: 1 } }, job),
});

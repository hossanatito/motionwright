import { plainEngine } from "../plain-engine/engine.js";
import { testBrokenEngine } from "./broken.js";

testBrokenEngine("ignores cancel", {
  render: (ctx, request, job) =>
    plainEngine.render(ctx, request, { ...job, signal: new AbortController().signal }),
});

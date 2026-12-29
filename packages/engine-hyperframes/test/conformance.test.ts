import { defineEngineTests, testContext } from "@motionwright/engine-api/conformance";
import { hyperframes } from "../src/index.ts";
import { withLog } from "./tools.ts";

defineEngineTests("HyperFrames", async () => ({
  engine: hyperframes,
  ctx: withLog(testContext()),
  template: "engine-test",
}));

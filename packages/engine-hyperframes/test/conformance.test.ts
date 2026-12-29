import { defineEngineTests, testContext } from "@motionwright/engine-api/conformance";
import { hyperframes } from "../src/index.ts";

defineEngineTests("HyperFrames", async () => ({
  engine: hyperframes,
  ctx: testContext(),
  template: "engine-test",
}));

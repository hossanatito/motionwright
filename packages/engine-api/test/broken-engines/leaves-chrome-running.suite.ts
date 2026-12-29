import type { Browser } from "puppeteer-core";
import { afterAll } from "vitest";
import { launchChrome } from "../../src/conformance.js";
import { plainEngine } from "../plain-engine/engine.js";
import { testBrokenEngine } from "./broken.js";

const left: Browser[] = [];

testBrokenEngine("leaves Chrome running", {
  async render(ctx, request, job) {
    left.push(await launchChrome(ctx.chromePath));
    return plainEngine.render(ctx, request, job);
  },
});

// Once the tests have seen them, so that they do not outlive the run.
afterAll(async () => {
  await Promise.all(left.map((browser) => browser.close()));
});

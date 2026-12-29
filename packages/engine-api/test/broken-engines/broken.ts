import { once } from "node:events";
import puppeteer from "puppeteer-core";
import { afterAll } from "vitest";
import { defineEngineTests, testContext } from "../../src/conformance.js";
import type { Engine } from "../../src/index.js";
import { type PlainContext, plainEngine } from "../plain-engine/engine.js";

/** Runs the engine tests on a copy of the plain engine with one fault an engine could really have. */
export function testBrokenEngine(name: string, fault: Partial<Engine>): void {
  const openBrowser = shareChrome(process.env.MW_SHARED_CHROME ?? "");
  defineEngineTests(name, async () => ({
    engine: { ...plainEngine, ...fault },
    ctx: { ...testContext(), openBrowser } as PlainContext,
  }));
}

/**
 * Lets each job open its pages in the Chrome at this address, which saves starting one for each.
 * Jobs take turns: with pages of several jobs in one Chrome, a busy machine has given pictures
 * without their transparent background.
 */
function shareChrome(browserWSEndpoint: string): PlainContext["openBrowser"] {
  const chrome = puppeteer.connect({ browserWSEndpoint });
  afterAll(async () => (await chrome).disconnect());

  let turn: Promise<unknown> = Promise.resolve();
  return async ({ signal }) => {
    const opening = turn.then(async () => (await chrome).createBrowserContext());
    const over = signal.aborted ? undefined : once(signal, "abort");
    const ended = Promise.all([opening, over]).then(([browser]) => browser.close());
    // The next job has its turn even if this one could not open or close its pages.
    turn = ended.catch(() => {});
    return { browser: await opening, ended: turn };
  };
}

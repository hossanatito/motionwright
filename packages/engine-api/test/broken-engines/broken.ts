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
 * That Chrome must have no other client: when one disconnects, Chrome drops the transparent
 * background of the pages of all the others. So it serves one engine, over one connection that
 * stays until the engine's tests are over.
 */
function shareChrome(browserWSEndpoint: string): PlainContext["openBrowser"] {
  const chrome = puppeteer.connect({ browserWSEndpoint });
  afterAll(async () => (await chrome).disconnect());

  return async ({ signal }) => {
    const browser = await (await chrome).createBrowserContext();
    const over = signal.aborted ? Promise.resolve() : once(signal, "abort");
    // A Chrome that has gone has closed its pages too.
    const ended = over.then(() => browser.close()).catch(() => {});
    return { browser, ended };
  };
}

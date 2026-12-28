// What the follow pages promise, checked in a real Chrome.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";
import { chromium } from "playwright-core";

import { bundlePreviews } from "./bundle-preview.mjs";
import { ROOT, chromePath } from "./lib.mjs";

let browser;
let folder;

before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), "sync-test-"));
  browser = await chromium.launch({ executablePath: chromePath() });
});

after(async () => {
  await browser?.close();
  await rm(folder, { recursive: true, force: true });
});

test("shown is sent after the refresh that draws the frame has been laid out", async () => {
  const { outputFiles } = await build({
    entryPoints: [path.join(ROOT, "graphics", "shared", "follow.js")],
    bundle: true,
    format: "iife",
    globalName: "followPage",
    write: false,
  });
  const page = await browser.newPage();
  await page.setContent(`<div id="box" style="width:10px;height:10px"></div>`);
  await page.addScriptTag({ content: outputFiles[0].text });

  // At the top level a page is its own parent, so it can be host and graphic at once.
  const orders = await page.evaluate(async () => {
    const box = document.getElementById("box");
    const send = window.postMessage.bind(window);
    let order = [];
    let laidOut = () => {};
    let shown = () => {};
    new ResizeObserver(() => {
      order.push("laid out");
      laidOut();
    }).observe(box);
    window.postMessage = (message) => {
      order.push(message.type);
      if (message.type === "shown") shown();
    };
    window.followPage.follow({
      length: 100,
      showFrame: (frame) => {
        order.push("drew");
        box.style.width = `${frame + 20}px`;
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 200));
    const all = [];
    for (const frame of [1, 2, 3, 4, 5]) {
      order = [];
      const both = Promise.all([new Promise((resolve) => (laidOut = resolve)), new Promise((resolve) => (shown = resolve))]);
      send({ mw: 1, type: "show", frame }, "*");
      await both;
      all.push(order.join(", "));
    }
    return all;
  });
  await page.close();
  assert.deepEqual(orders, Array(5).fill("drew, laid out, shown"));
});

test("the HyperFrames graphic does not pass off a time past its end as its last frame", async () => {
  await bundlePreviews({ seconds: 1, out: folder });
  const page = await browser.newPage();
  await page.goto(pathToFileURL(path.join(folder, "preview", "hyperframes", "index.html")).href);
  await page.waitForFunction(() => window.__renderReady && window.__player);
  const digitsAt = (seconds) =>
    page.evaluate((time) => {
      window.__player.renderSeek(time);
      return document.getElementById("digits").textContent;
    }, seconds);
  assert.equal(await digitsAt(29 / 30), "0029");
  assert.equal(await digitsAt(1), "0030");
  await page.close();
});

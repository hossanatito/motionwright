import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "puppeteer-core";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import {
  browserScript,
  launchChrome,
  type OpenPreview,
  openPreview,
  testContext,
} from "../src/test-tools.js";

// Both follow files run here as they do in the app: one in a plain page, one in an isolated frame.

// Longer than the wait for a message, so that a missing one is reported by name.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

let browser: Browser;
let root: string;
let preview: OpenPreview | undefined;

beforeAll(async () => {
  browser = await launchChrome(testContext().chromePath);
  root = await mkdtemp(join(tmpdir(), "mw-follow-"));
  await writeFile(join(root, "follow-page.js"), await browserScript("follow-page"));
});

afterEach(async () => {
  await preview?.close();
  preview = undefined;
});

afterAll(async () => {
  await browser?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

async function open(script: string): Promise<OpenPreview> {
  await writeFile(
    join(root, "index.html"),
    `<!doctype html><p id="frame"></p><script type="module">
      import { followHost } from "./follow-page.js";
      ${script}
    </script>`,
  );
  preview = await openPreview(browser, { root, entry: "index.html" }, { width: 160, height: 90 });
  return preview;
}

/** Runs code inside the graphic's own page. */
async function inPage<T>(code: string): Promise<T> {
  const frame = await (await preview?.page.$("iframe"))?.contentFrame();
  return frame?.evaluate(code) as Promise<T>;
}

/** Long enough for a message that should not come to have come. */
const settle = () => new Promise((done) => setTimeout(done, 200));

test("says ready with the length, then answers a frame with shown", async () => {
  const page = await open(`
    followHost({ length: 30, showFrame: (n) => { document.querySelector("#frame").textContent = n; } });
  `);
  await page.waitForReady();
  await page.show(12);
  await page.waitForShown(12);

  expect(await page.events()).toEqual([
    { type: "ready", length: 30 },
    { type: "shown", frame: 12 },
  ]);
  expect(await inPage(`document.querySelector("#frame").textContent`)).toBe("12");
});

test("says shown one animation frame after the drawing settles, and no sooner", async () => {
  const page = await open(`
    globalThis.log = [];
    globalThis.waiting = [];
    globalThis.requestAnimationFrame = (callback) => waiting.push(callback);
    followHost({ length: 30, showFrame: async (n) => {
      await new Promise((done) => { globalThis.finishDrawing = done; });
      log.push(n);
    } });
  `);
  await page.waitForReady();
  await page.show(3);
  await settle();
  expect(await inPage("waiting.length")).toBe(0);

  await inPage("finishDrawing()");
  await settle();
  expect(await inPage("log")).toEqual([3]);
  expect(await inPage("waiting.length")).toBe(1);
  expect(await page.events()).toEqual([{ type: "ready", length: 30 }]);

  await inPage("waiting.shift()(0)");
  await page.waitForShown(3);
});

test("draws only the newest of the frames that arrive during a drawing", async () => {
  const page = await open(`
    globalThis.drawn = [];
    followHost({ length: 30, showFrame: async (n) => {
      drawn.push(n);
      await new Promise((done) => setTimeout(done, 100));
    } });
  `);
  await page.waitForReady();
  await page.show(1, 2, 3, 4);
  await page.waitForShown(4);
  await settle();

  expect(await inPage("drawn")).toEqual([1, 4]);
  expect((await page.events()).slice(1)).toEqual([
    { type: "shown", frame: 1 },
    { type: "shown", frame: 4 },
  ]);
});

test("shows the last frame for one past the end, and says which it showed", async () => {
  const page = await open(`
    globalThis.drawn = [];
    followHost({ length: 30, showFrame: (n) => { drawn.push(n); } });
  `);
  await page.waitForReady();
  await page.show(500);
  await page.waitForShown(29);
  expect(await inPage("drawn")).toEqual([29]);
});

test("reports a drawing that fails and still shows later frames", async () => {
  const page = await open(`
    followHost({ length: 30, showFrame: (n) => {
      if (n === 1) throw new Error("no picture for frame 1");
      if (n === 2) return Promise.reject("no picture for frame 2");
    } });
  `);
  await page.waitForReady();
  await page.show(1);
  await page.waitForProblem();
  await page.show(2);
  await page.show(3);
  await page.waitForShown(3);

  expect((await page.events()).slice(1)).toEqual([
    { type: "problem", message: "no picture for frame 1" },
    { type: "problem", message: "no picture for frame 2" },
    { type: "shown", frame: 3 },
  ]);
});

test("the page ignores malformed messages and ones not from the editor", async () => {
  const page = await open(`
    globalThis.drawn = [];
    followHost({ length: 30, showFrame: (n) => { drawn.push(n); } });
  `);
  await page.waitForReady();
  await page.page.evaluate(() => {
    const target = document.querySelector("iframe")?.contentWindow;
    for (const message of [
      null,
      "show 5",
      { type: "show", frame: 5 },
      { mw: 2, type: "show", frame: 5 },
      { mw: 1, type: "play", frame: 5 },
      { mw: 1, type: "show" },
      { mw: 1, type: "show", frame: "5" },
      { mw: 1, type: "show", frame: 5.5 },
      { mw: 1, type: "show", frame: -5 },
      { mw: 1, type: "show", frame: Number.NaN },
    ]) {
      target?.postMessage(message, "*");
    }
  });
  // Well formed, but sent by the graphic's own page rather than the editor.
  await inPage(`window.postMessage({ mw: 1, type: "show", frame: 6 }, "*")`);
  await settle();
  await page.show(7);
  await page.waitForShown(7);

  expect(await inPage("drawn")).toEqual([7]);
});

test("the editor ignores malformed messages", async () => {
  const page = await open(`
    for (const message of [
      null,
      "ready",
      { type: "ready", length: 5 },
      { mw: 1, type: "ready" },
      { mw: 1, type: "ready", length: 0 },
      { mw: 1, type: "ready", length: "5" },
      { mw: 1, type: "shown", frame: -1 },
      { mw: 1, type: "shown", frame: 1.5 },
      { mw: 1, type: "problem", message: 5 },
      { mw: 1, type: "other" },
    ]) parent.postMessage(message, "*");
    followHost({ length: 30, showFrame() {} });
  `);
  await page.waitForReady();
  expect(await page.events()).toEqual([{ type: "ready", length: 30 }]);
});

test("the editor ignores messages from any other window", async () => {
  const page = await open(`followHost({ length: 30, showFrame() {} });`);
  await page.waitForReady();
  await page.page.evaluate(async () => {
    const message = { mw: 1, type: "shown", frame: 9 };
    window.postMessage(message, "*");
    const other = document.createElement("iframe");
    other.setAttribute("sandbox", "allow-scripts");
    other.srcdoc = `<script>parent.postMessage(${JSON.stringify(message)}, "*")</script>`;
    document.body.append(other);
    await new Promise((done) => {
      other.onload = done;
    });
  });
  await settle();
  await page.show(4);
  await page.waitForShown(4);

  expect((await page.events()).slice(1)).toEqual([{ type: "shown", frame: 4 }]);
});

test("a frame asked for before the page is ready is shown once it is", async () => {
  const page = await open(`
    await new Promise((done) => setTimeout(done, 300));
    followHost({ length: 30, showFrame() {} });
  `);
  await page.show(3, 8);
  await page.waitForShown(8);
  expect(await page.events()).toEqual([
    { type: "ready", length: 30 },
    { type: "shown", frame: 8 },
  ]);
});

test("nothing is heard after close", async () => {
  const page = await open(`
    globalThis.drawn = [];
    followHost({ length: 30, showFrame: (n) => { drawn.push(n); } });
  `);
  await page.waitForReady();
  await page.page.evaluate(() => {
    const { preview } = globalThis as unknown as { preview: { close(): void } };
    preview.close();
  });
  await page.show(5);
  await inPage(`parent.postMessage({ mw: 1, type: "shown", frame: 5 }, "*")`);
  await settle();
  expect(await page.events()).toEqual([{ type: "ready", length: 30 }]);
  expect(await inPage("drawn")).toEqual([]);
});

test("a page that reaches outside its folder is stopped and found out", async () => {
  const page = await open(`
    await fetch("https://example.com/data.json").catch(() => {});
    new Image().src = "https://example.com/picture.png";
    try { new WebSocket("wss://example.com/socket"); } catch {}
    await fetch("/missing.json").catch(() => {});
    followHost({ length: 30, showFrame() {} });
  `);
  await page.waitForReady();
  await settle();
  expect(page.refused.toSorted()).toEqual([
    "/missing.json (not in the preview folder)",
    expect.stringContaining("https://example.com/data.json"),
    expect.stringContaining("https://example.com/picture.png"),
    expect.stringContaining("wss://example.com/socket"),
  ]);
});

test("a page that sends its frame elsewhere is stopped and found out", async () => {
  const page = await open(`
    followHost({ length: 30, showFrame() {} });
    location.href = "https://example.com/";
  `);
  await vi.waitFor(() =>
    expect(page.refused).toEqual([expect.stringContaining("https://example.com")]),
  );
});

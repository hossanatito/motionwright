import { createSocket } from "node:dgram";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import {
  browserScript,
  launchChrome,
  type OpenPreview,
  openPreview,
  testContext,
} from "../src/test-tools.js";

// Both follow files run here as they do in the app: one in a plain page, one in an isolated frame.

// Chrome's first start has taken 16 seconds on GitHub's machines.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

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
  // Windows can hold on to a file for a moment after the program using it has ended.
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function open(script: string): Promise<OpenPreview> {
  await writeFile(
    join(root, "index.html"),
    `<!doctype html><p id="frame"></p><script type="module">
      import { followHost, reportProblem } from "./follow-page.js";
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

test("waits for one animation frame after the drawing settles, and no more", async () => {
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

test("says shown only after the browser has laid the frame out", async () => {
  // The observer reports in the middle of a screen refresh: after the animation frames, once layout
  // is done. Its report and `shown` reach the editor in the order they were sent.
  const page = await open(`
    const box = document.querySelector("#frame");
    new ResizeObserver(() => {
      if (box.dataset.frame) reportProblem("laid out " + box.dataset.frame);
    }).observe(box);
    followHost({ length: 30, showFrame: (n) => {
      box.dataset.frame = n;
      box.style.width = n + 10 + "px";
    } });
  `);
  await page.waitForReady();
  for (const frame of [4, 5, 6]) {
    await page.show(frame);
    await page.waitForShown(frame);
  }
  await settle();
  expect((await page.events()).slice(1)).toEqual(
    [4, 5, 6].flatMap((frame) => [
      { type: "problem", message: `laid out ${frame}` },
      { type: "shown", frame },
    ]),
  );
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

test("a frame asked for while the editor hears ready replaces an earlier one", async () => {
  const page = await open(`
    globalThis.drawn = [];
    await new Promise((done) => setTimeout(done, 300));
    followHost({ length: 90, showFrame: (n) => { drawn.push(n); } });
  `);
  await page.page.evaluate(() => {
    const host = globalThis as unknown as {
      preview: { show(frame: number): void };
      whenReady(): void;
    };
    host.whenReady = () => host.preview.show(50);
  });
  await page.show(3);
  await page.waitForShown(50);
  await settle();
  expect(await inPage("drawn")).toEqual([50]);
});

/** Loads the page again, as the editor does after a settings change. */
const reload = (page: OpenPreview, ...frames: number[]) =>
  page.page.evaluate((list) => {
    const { preview } = globalThis as unknown as { preview: { show(frame: number): void } };
    const frame = document.querySelector("iframe") as HTMLIFrameElement;
    const address = frame.src;
    frame.src = address;
    for (const wanted of list) preview.show(wanted);
  }, frames);

test("a page that loads again shows the frame it was on", async () => {
  const page = await open("followHost({ length: 90, showFrame() {} });");
  await page.show(40);
  await page.waitForShown(40);
  await reload(page);
  await vi.waitFor(
    async () =>
      expect(await page.events()).toEqual([
        { type: "ready", length: 90 },
        { type: "shown", frame: 40 },
        { type: "ready", length: 90 },
        { type: "shown", frame: 40 },
      ]),
    60_000,
  );
});

test("a frame asked for while a page loads again is not lost", async () => {
  const page = await open("followHost({ length: 90, showFrame() {} });");
  await page.show(40);
  await page.waitForShown(40);
  await reload(page, 41, 42);
  await vi.waitFor(
    async () =>
      expect((await page.events()).slice(-2)).toEqual([
        { type: "ready", length: 90 },
        { type: "shown", frame: 42 },
      ]),
    60_000,
  );
});

test("a page that cannot get ready can say why", async () => {
  const page = await open(`
    reportProblem(new Error("the font did not load"));
    reportProblem("nor did the logo");
  `);
  await page.waitForProblem();
  await settle();
  expect(await page.events()).toEqual([
    { type: "problem", message: "the font did not load" },
    { type: "problem", message: "nor did the logo" },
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

test("Chrome lets neither packets nor name lookups out for WebRTC", async () => {
  const outside = Object.values(networkInterfaces())
    .flat()
    .find((address) => address?.family === "IPv4" && !address.internal);
  if (!outside) throw new Error("This test needs a network address besides 127.0.0.1");
  const listener = createSocket("udp4");
  let packets = 0;
  listener.on("message", () => packets++);
  await new Promise<void>((done) => listener.bind(0, outside.address, done));

  const servers = [
    { urls: `stun:${outside.address}:${listener.address().port}` },
    ...[
      "stun:name-in-stun.example:3478",
      "turn:name-in-turn.example:3478?transport=tcp",
      "turns:name-in-turns.example:443?transport=tcp",
    ].map((urls) => ({ urls, username: "a", credential: "b" })),
  ];
  await writeFile(
    join(root, "index.html"),
    `<!doctype html><script>
      const call = new RTCPeerConnection({ iceServers: ${JSON.stringify(servers)} });
      call.createDataChannel("x");
      call.createOffer().then((offer) => call.setLocalDescription(offer));
    </script>`,
  );

  /** What gets out of a Chrome that opens the page. */
  const callFrom = async (launch: (args: string[]) => Promise<Browser>) => {
    packets = 0;
    const log = join(root, "network.json");
    // Chrome logs the lookups it makes itself, but not those it leaves to the system.
    const chrome = await launch([`--log-net-log=${log}`, "--enable-features=AsyncDns"]);
    try {
      const size = { width: 160, height: 90 };
      const page = await openPreview(chrome, { root, entry: "index.html" }, size);
      await new Promise((done) => setTimeout(done, 1500));
      await page.close();
    } finally {
      await chrome.close();
    }
    return { packets, lookups: namesLookedUp(await readFile(log, "utf8")) };
  };

  const { chromePath } = testContext();
  try {
    const open = await callFrom((args) => puppeteer.launch({ executablePath: chromePath, args }));
    expect(open.packets, "packets from a Chrome with no block").toBeGreaterThan(0);
    // Some machines also try each name with their network's own ending added.
    expect(open.lookups, "lookups by a Chrome with no block").toEqual(
      expect.arrayContaining([
        "name-in-stun.example",
        "name-in-turn.example",
        "name-in-turns.example",
      ]),
    );
    expect(await callFrom((args) => launchChrome(chromePath, { args }))).toEqual({
      packets: 0,
      lookups: [],
    });
  } finally {
    listener.close();
  }
});

/** The names in this file's test page that a Chrome network log says were asked of a name server. */
function namesLookedUp(log: string): string[] {
  const { constants, events } = readNetworkLog(log);
  const query = constants.logEventTypes.DNS_TRANSACTION_QUERY;
  const names = events
    .filter((event: { type: number }) => event.type === query)
    .map((event: { params?: { qname?: string } }) => event.params?.qname)
    .filter((name?: string) => name?.startsWith("name-in-"));
  return [...new Set<string>(names)].sort();
}

/**
 * Reads a Chrome network log. Chrome finishes it as it closes. If it is ended first, the part that is
 * missing could hold a lookup, so what is there cannot show that there were none.
 */
function readNetworkLog(log: string) {
  try {
    return JSON.parse(log);
  } catch (error) {
    throw new Error("Chrome was ended before it finished its network log. Run this test again.", {
      cause: error,
    });
  }
}

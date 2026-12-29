// A graphic that means harm, in Chrome, with the policy and the switches that the app uses. The same
// graphic is tried in the app's own window by window.ts.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { testContext } from "@motionwright/engine-api/test-tools";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterEach, expect, test } from "vitest";
import {
  attempts,
  HOSTILE_PAGE,
  LAST_WAY_OUT,
  listen,
  missingSwitches,
  openFrames,
  PICTURE,
  switchesFor,
  THINGS_TO_READ,
  WAYS_OUT,
  whatGotThrough,
} from "./kit.ts";

const agreement = readFileSync(
  new URL("../../../docs/agreements/engine-interface.md", import.meta.url),
  "utf8",
);
const [POLICY] = /^default-src .*$/m.exec(agreement) ?? [];
const ends: (() => unknown)[] = [];
afterEach(async () => {
  for (const end of ends.splice(0).reverse()) await end();
});

/** What a server gives, by path or address. */
type Files = Record<string, { type: string; body: string | Buffer }>;

async function serve(files: Files, headers: Record<string, string> = {}): Promise<string> {
  const server = createServer(({ url = "" }, response) => {
    const file = files[url];
    const type = file?.type ?? "text/plain";
    response.writeHead(file ? 200 : 404, { ...headers, "content-type": type });
    response.end(file?.body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  ends.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const html = (body: string) => ({ type: "text/html", body });
const WINDOW = `<!doctype html><title>The window</title><script>
  window.commands = [];
  window.__TAURI_INTERNALS__ = { invoke: async (name) => commands.push(name) };
</script>`;
/** Where Tauri has the app's window and the user's files on Windows. */
const APP = "http://tauri.localhost";
const MEDIA = "http://mwmedia.localhost/logo.png";
const FILES = { "/one/index.html": html(HOSTILE_PAGE), "/two/index.html": html(HOSTILE_PAGE) };

/**
 * Answers these addresses inside the browser, whichever frame asks, as Tauri does. So Chrome does
 * not take the window for a page of this computer, which could load others from here freely.
 */
async function answerInside(browser: Browser, files: Files) {
  const session = await browser.target().createCDPSession();
  session.on("Fetch.requestPaused", ({ requestId, request }) => {
    const file = files[request.url.replace(/#.*/, "")];
    const responseHeaders = [
      { name: "Content-Type", value: file?.type ?? "text/plain" },
      // Whoever may ask at all may read it, so only the graphic's own policy is in the way.
      { name: "Access-Control-Allow-Origin", value: "*" },
    ];
    const body = Buffer.from(file?.body ?? "").toString("base64");
    const answer = { requestId, responseCode: file ? 200 : 404, responseHeaders, body };
    // The frame that asked can be gone.
    session.send("Fetch.fulfillRequest", answer).catch(() => {});
  });
  const patterns = [`${APP}/*`, "http://mwmedia.localhost/*"].map((urlPattern) => ({ urlPattern }));
  await session.send("Fetch.enable", { patterns });
}

async function open(isProtected: boolean) {
  const policy = {
    "content-security-policy": POLICY ?? "",
    "access-control-allow-origin": "*",
  };
  // Without protection the graphics are pages of the window's own address.
  const graphics = isProtected ? await serve(FILES, policy) : APP;
  const ports = await listen(isProtected ? [...WAYS_OUT, LAST_WAY_OUT] : WAYS_OUT);
  ends.push(() => {
    for (const port of ports) port.close();
  });
  const browser = await puppeteer.launch({
    executablePath: testContext().chromePath,
    args: isProtected
      ? switchesFor(Number(new URL(graphics).port))
      : // Chrome itself keeps such a window from what is on this computer.
        ["--no-proxy-server", "--disable-features=LocalNetworkAccessChecks"],
  });
  ends.push(() => browser.close());
  const own = { [`${APP}/`]: html(WINDOW), [MEDIA]: { type: "image/png", body: PICTURE } };
  const pages = Object.entries(FILES).map(([path, file]) => [APP + path, file]);
  await answerInside(browser, { ...own, ...(isProtected ? {} : Object.fromEntries(pages)) });
  const page = await browser.newPage();
  await page.goto(`${APP}/`);
  const all = attempts(ports, MEDIA);
  const answers = await page.evaluate(openFrames, {
    addresses: [`${graphics}/one/index.html`, `${graphics}/two/index.html`],
    ...{ all, sandbox: isProtected ? "allow-scripts" : undefined, waitMs: 8000 },
  });
  return {
    all: [...ports.map(({ name, host }) => `${name} to ${host}`), ...THINGS_TO_READ],
    through: whatGotThrough(ports, answers),
    tried: answers.map(({ attempt }) => attempt),
    commands: await page.evaluate("window.commands"),
    isStillThere: page.url() === `${APP}/`,
  };
}

test("a graphic can reach nothing and read nothing", { timeout: 60_000 }, async () => {
  const { through, tried, commands, isStillThere } = await open(true);
  expect(through).toEqual([]);
  expect(commands).toEqual([]);
  expect(isStillThere).toBe(true);
  // They did run.
  const quiet = ["leave", "refresh", "click"];
  const expected = [...WAYS_OUT, LAST_WAY_OUT, ...THINGS_TO_READ];
  for (const name of expected) if (!quiet.includes(name)) expect(tried).toContain(name);
});

// Otherwise the test above could pass because the attempts do not work.
test("without protection the same graphic gets everywhere", { timeout: 60_000 }, async () => {
  const { all, through, commands } = await open(false);
  expect(through.sort()).toEqual(all.sort());
  expect(commands).not.toEqual([]);
});

test("the test for Windows sees which switches did not reach the browser", () => {
  const all = switchesFor(50123);
  const [features = "", ...others] = all;
  // A browser adds features of its own, and Windows puts quotes around what has spaces.
  const quoted = others.map((text) => text.replace(/=(.* .*)$/, '="$1"'));
  const line = `"C:\\a b\\msedgewebview2.exe" ${features},another ${quoted.join(" ")} --lang=en`;
  expect(missingSwitches([line], 50123)).toEqual([]);
  expect(missingSwitches([], 50123)).toEqual(all);
  expect(missingSwitches([line], 50124)).toEqual([
    "--proxy-bypass-list=<-loopback>;127.0.0.1:50124",
  ]);
  const without = line.replace(",LocalNetworkAccessChecks", "");
  expect(missingSwitches([without], 50123)).toEqual([features]);
  // Half a switch is none.
  expect(missingSwitches([line.replace("proxy-server=http://127.0.0.1:9", "$&9")], 50123)).toEqual([
    "--proxy-server=http://127.0.0.1:9",
  ]);
});

test("the test for Windows asks for a real Chrome before anything else", () => {
  const script = fileURLToPath(new URL("./window.ts", import.meta.url));
  for (const path of [undefined, "/there/is/no/chrome"]) {
    const env = { ...process.env, MW_CHROME_PATH: path };
    const args = [script, "MotionWright.exe", "--devtools-port", "9222"];
    const { status, stderr } = spawnSync(process.execPath, args, { env, encoding: "utf8" });
    expect(status).toBe(1);
    expect(stderr).toContain("Set MW_CHROME_PATH to a real Chrome");
  }
});

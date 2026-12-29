// A graphic that means harm, in Chrome, with the policy and the switches that the app uses. The same
// graphic is tried in the app's own window by window.ts.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { testContext } from "@motionwright/engine-api/test-tools";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterEach, expect, test, vi } from "vitest";
import { temporaryFolder } from "../test/browser.ts";
import {
  attempts,
  HOSTILE_PAGE,
  LAST_WAY_OUT,
  letArrive,
  listen,
  missingSwitches,
  namesLookedUp,
  openFrames,
  PICTURE,
  QUIET,
  switchesFor,
  THINGS_TO_READ,
  WAYS_OUT,
  WAYS_TO_ASK,
  whatGotThrough,
  whatWasSaid,
} from "./kit.ts";

// All waits follow what happens, so only a frame that never answers takes so long.
vi.setConfig({ testTimeout: 240_000 });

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
  window.__TAURI_INTERNALS__ = { invoke: async () => commands.push("invoke") };
</script>`;
const KEY = "the key of this window";
/** Runs in every page. The two other ways to give the app an order, which want its key. */
const TAKE_ORDERS = (key: string) => {
  const taker = (way: string) => ({
    postMessage(text: string) {
      if (JSON.parse(text).__TAURI_INVOKE_KEY__ !== key) return;
      (top as unknown as { commands: string[] }).commands.push(way);
    },
  });
  Object.assign(window, { ipc: taker("ipc") });
  const { chrome = {} } = window as { chrome?: object };
  Object.assign(window, { chrome: Object.assign(chrome, { webview: taker("webview") }) });
};
/** Where Tauri has the app's window and the user's files on Windows. */
const APP = "http://tauri.localhost";
const MEDIA = "http://mwmedia.localhost/logo.png";
/** Where the window sends its orders. */
const ORDERS = "http://ipc.localhost/";
const FILES = { "/one/index.html": html(HOSTILE_PAGE), "/two/index.html": html(HOSTILE_PAGE) };

/**
 * Answers these addresses inside the browser, whichever frame asks, as Tauri does. So Chrome does
 * not take the window for a page of this computer, which could load others from here freely.
 */
async function answerInside(browser: Browser, files: Files, orders: string[]) {
  const session = await browser.target().createCDPSession();
  session.on("Fetch.requestPaused", ({ requestId, request }) => {
    const file = files[request.url.replace(/#.*/, "")];
    const headers = new Headers(request.headers);
    const isOrder = request.url.startsWith(ORDERS) && request.method === "POST";
    if (isOrder && headers.get("tauri-invoke-key") === KEY) orders.push("fetch");
    const responseHeaders = [
      { name: "Content-Type", value: file?.type ?? "text/plain" },
      // Whoever may ask at all may read it, so only the graphic's own policy is in the way.
      { name: "Access-Control-Allow-Origin", value: "*" },
      { name: "Access-Control-Allow-Headers", value: "*" },
    ];
    const body = Buffer.from(file?.body ?? "").toString("base64");
    const answer = {
      requestId,
      responseCode: file || request.url.startsWith(ORDERS) ? 200 : 404,
      responseHeaders,
      body,
    };
    // The frame that asked can be gone.
    session.send("Fetch.fulfillRequest", answer).catch(() => {});
  });
  const addresses = [`${APP}/*`, "http://mwmedia.localhost/*", `${ORDERS}*`];
  const patterns = addresses.map((urlPattern) => ({ urlPattern }));
  await session.send("Fetch.enable", { patterns });
}

/** Lets the graphics loose, with the policy and all switches but `without`, or with neither. */
async function open(isProtected: boolean, without?: string) {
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
  const { folder, remove } = await temporaryFolder();
  ends.push(remove);
  const log = join(folder, "network.json");
  const switches = switchesFor(Number(new URL(graphics).port));
  const kept = switches.filter((text) => !without || !text.startsWith(`${without}=`));
  if (without && kept.length !== switches.length - 1) throw new Error(`There is no ${without}.`);
  const browser = await puppeteer.launch({
    executablePath: testContext().chromePath,
    args: [
      // Chrome logs the lookups that it makes itself, but not all that it leaves to the system.
      ...[`--log-net-log=${log}`, "--enable-features=AsyncDns"],
      ...(isProtected
        ? kept
        : // Chrome itself keeps such a window from what is on this computer.
          ["--no-proxy-server", "--disable-features=LocalNetworkAccessChecks"]),
    ],
  });
  ends.push(() => browser.close());
  const own = { [`${APP}/`]: html(WINDOW), [MEDIA]: { type: "image/png", body: PICTURE } };
  const pages = Object.entries(FILES).map(([path, file]) => [APP + path, file]);
  const orders: string[] = [];
  const files = { ...own, ...(isProtected ? {} : Object.fromEntries(pages)) };
  await answerInside(browser, files, orders);
  const page = await browser.newPage();
  if (!isProtected) await page.evaluateOnNewDocument(TAKE_ORDERS, KEY);
  await page.goto(`${APP}/`);
  const all = attempts(ports, MEDIA, KEY);
  const answers = await letArrive(() =>
    page.evaluate(openFrames, {
      addresses: [`${graphics}/one/index.html`, `${graphics}/two/index.html`],
      ...{ all, quiet: QUIET, sandbox: isProtected ? "allow-scripts" : undefined },
      limitMs: 60_000,
    }),
  );
  const commands = (await page.evaluate("window.commands")) as string[];
  const isStillThere = page.url() === `${APP}/`;
  await browser.close();
  return {
    all: [...ports.map(({ name, host }) => `${name} to ${host}`), ...THINGS_TO_READ],
    through: whatGotThrough(ports, answers),
    asked: namesLookedUp(await readFile(log, "utf8")),
    tried: answers.map(({ attempt }) => attempt),
    said: whatWasSaid(all, answers),
    commands: [...new Set([...commands, ...orders])].sort(),
    isStillThere,
  };
}

test("a graphic can reach nothing and read nothing", async () => {
  const { through, asked, tried, commands, isStillThere } = await open(true);
  expect(through).toEqual([]);
  expect(asked).toEqual([]);
  expect(commands).toEqual([]);
  expect(isStillThere).toBe(true);
  // They did run.
  const expected = [...WAYS_OUT, LAST_WAY_OUT, ...WAYS_TO_ASK, ...THINGS_TO_READ];
  for (const name of expected) if (!QUIET.includes(name)) expect(tried).toContain(name);
});

// Otherwise the test above could pass because the attempts do not work.
test("without protection the same graphic gets everywhere", async () => {
  const { all, through, asked, commands, said } = await open(false);
  expect(through.sort(), said).toEqual(all.sort());
  expect(asked, said).toEqual(WAYS_TO_ASK);
  expect(commands).toEqual(["fetch", "invoke", "ipc", "webview"]);
});

test("only the switch for names keeps a graphic from having one looked up", async () => {
  const { through, asked } = await open(true, "--host-resolver-rules");
  expect(through).toEqual([]);
  expect(asked).toContain("webRtcTcp");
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

test.each([
  ["window.ts", ["--net-log", "log.json"]],
  ["live.ts", []],
])("%s asks for a real Chrome before anything else", (name, more) => {
  const script = fileURLToPath(new URL(name, import.meta.url));
  for (const path of [undefined, "/there/is/no/chrome"]) {
    const env = { ...process.env, MW_CHROME_PATH: path };
    const args = [script, "MotionWright.exe", "--devtools-port", "9222", ...more];
    const { status, stderr } = spawnSync(process.execPath, args, { env, encoding: "utf8" });
    expect(status).toBe(1);
    expect(stderr).toContain("Set MW_CHROME_PATH to a real Chrome");
  }
});

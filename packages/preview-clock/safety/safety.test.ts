// A graphic that means harm, in Chrome, with the policy and the switches that the app uses. The same
// graphic is tried in the app's own window by window.ts.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { testContext } from "@motionwright/engine-api/test-tools";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterEach, describe, expect, test, vi } from "vitest";
import { temporaryFolder } from "../test/browser.ts";
import {
  APP_ADDRESSES,
  asTheAppSees,
  attempts,
  bindPackets,
  COUNTS_NETWORK,
  closeFully,
  HOSTILE_PAGE,
  LAST_WAY_OUT,
  letArrive,
  listen,
  missingSwitches,
  namesLookedUp,
  networkCounts,
  openFrames,
  openPair,
  PICTURE,
  QUIET,
  switchesFor,
  THINGS_TO_READ,
  upToItsEnd,
  WAYS_OUT,
  WAYS_TO_ASK,
  watchApp,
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
type Files = Record<string, { type: string; body: string | Buffer; policy?: string }>;

/** Gives each preview only under a host of its own, as the app's server does. */
async function serve(previews: string[], headers: Record<string, string>): Promise<string[]> {
  const names = previews.map(() => randomUUID().replaceAll("-", ""));
  const hosts = () => {
    const { port } = server.address() as AddressInfo;
    return names.map((name) => `${name}.localhost:${port}`);
  };
  const server = createServer(({ url, headers: { host = "" } }, response) => {
    const page = previews[hosts().indexOf(host)];
    const status = page === undefined ? 403 : url === "/index.html" ? 200 : 404;
    response.writeHead(status, { ...headers, "content-type": "text/html" });
    response.end(status === 200 ? page : undefined);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  ends.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return hosts().map((host) => `http://${host}/index.html`);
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
const PATHS = ["/one/index.html", "/two/index.html"];
/** How many names the window's policy has in the app. */
const NAMES = 256;
/** What the window's policy says of frames: the names of the previews, any name, or nothing. */
type Frames = "names" | "any name" | "nothing";

/**
 * Answers these addresses inside the browser, whichever frame asks, as Tauri does. So Chrome does
 * not take the window for a page of this computer, which could load others from here freely.
 */
async function answerInside(browser: Browser, files: Files, orders: string[], isRefusing: boolean) {
  const session = await browser.target().createCDPSession();
  session.on("Fetch.requestPaused", ({ requestId, request }) => {
    const { scheme, authority, pathname } = asTheAppSees(request.url) ?? {};
    const isOrder = scheme === "ipc" && ["POST", "OPTIONS"].includes(request.method);
    const key = new Headers(request.headers).get("tauri-invoke-key");
    if (isOrder && request.method === "POST" && key === KEY) orders.push("fetch");
    // Neither of the two looks at the rest of the name by itself.
    const isRefused = isRefusing && scheme !== "ipc" && authority !== "localhost";
    const file = isRefused ? undefined : files[`${scheme}:${pathname}`];
    const responseHeaders = [
      { name: "Content-Type", value: file?.type ?? "text/plain" },
      // Whoever may ask at all may read it, so only the graphic's own policy is in the way.
      { name: "Access-Control-Allow-Origin", value: "*" },
      { name: "Access-Control-Allow-Headers", value: "*" },
      ...(file?.policy ? [{ name: "Content-Security-Policy", value: file.policy }] : []),
    ];
    const body = Buffer.from(file?.body ?? "").toString("base64");
    const answer = {
      requestId,
      responseCode: file || isOrder ? 200 : scheme === "ipc" ? 405 : isRefused ? 403 : 404,
      responseHeaders,
      body,
    };
    // The frame that asked can be gone.
    session.send("Fetch.fulfillRequest", answer).catch(() => {});
  });
  const patterns = APP_ADDRESSES.map((urlPattern) => ({ urlPattern }));
  await session.send("Fetch.enable", { patterns });
}

interface Protection {
  /** The switch that is missing. */
  without?: string;
  frames?: Frames;
  /** Whether the app's pages and the media are given only under their plain names. */
  isRefusing?: boolean;
}

/** Lets the graphics loose, with the policies and the switches, or with none of them. */
async function open(
  isProtected: boolean,
  { without, frames = "names", isRefusing = true }: Protection = {},
) {
  const policy = {
    "content-security-policy": POLICY ?? "",
    "access-control-allow-origin": "*",
  };
  // Without protection the graphics are pages of the window's own address.
  const addresses = isProtected
    ? await serve([HOSTILE_PAGE, HOSTILE_PAGE], policy)
    : PATHS.map((path) => APP + path);
  const [first = ""] = addresses;
  const { port: previewPort } = new URL(first);
  const ports = await listen(isProtected ? [...WAYS_OUT, LAST_WAY_OUT] : WAYS_OUT);
  ends.push(() => {
    for (const port of ports) port.close();
  });
  const { folder, remove } = await temporaryFolder();
  ends.push(remove);
  const log = join(folder, "network.json");
  const switches = switchesFor(Number(previewPort));
  const kept = switches.filter((text) => !without || !text.startsWith(`${without}=`));
  if (without && kept.length !== switches.length - 1) throw new Error(`There is no ${without}.`);
  const browser = await puppeteer.launch({
    executablePath: testContext().chromePath,
    args: [
      // Chrome logs the lookups that it makes itself, but not all that it leaves to the system.
      ...[`--log-net-log=${log}`, `--enable-features=AsyncDns,${COUNTS_NETWORK}`],
      ...(isProtected
        ? kept
        : // Chrome itself keeps such a window from what is on this computer.
          ["--no-proxy-server", "--disable-features=LocalNetworkAccessChecks"]),
    ],
  });
  ends.push(() => browser.close());
  const spare = Array.from({ length: NAMES - addresses.length }, () => {
    return `http://${randomUUID().replaceAll("-", "")}.localhost:${previewPort}`;
  });
  const allowed = {
    names: [...spare, ...addresses.map((address) => new URL(address).origin)].join(" "),
    "any name": `http://*.localhost:${previewPort}`,
    nothing: undefined,
  }[frames];
  const policyOfWindow = isProtected && allowed ? `frame-src ${allowed}` : undefined;
  const own: Files = {
    "tauri:/": { ...html(WINDOW), policy: policyOfWindow },
    [`mwmedia:${new URL(MEDIA).pathname}`]: { type: "image/png", body: PICTURE },
  };
  const pages = PATHS.map((path) => [`tauri:${path}`, html(HOSTILE_PAGE)]);
  const orders: string[] = [];
  const files = { ...own, ...(isProtected ? {} : Object.fromEntries(pages)) };
  await answerInside(browser, files, orders, isRefusing);
  const page = await browser.newPage();
  if (!isProtected) await page.evaluateOnNewDocument(TAKE_ORDERS, KEY);
  await page.goto(`${APP}/`);
  const app = watchApp(page);
  const all = attempts(ports, { media: MEDIA, key: KEY, previews: first });
  const answers = await letArrive(() =>
    page.evaluate(openFrames, {
      ...{ addresses, all, quiet: QUIET, sandbox: isProtected ? "allow-scripts" : undefined },
      limitMs: 60_000,
    }),
  );
  const commands = (await page.evaluate("window.commands")) as string[];
  const isStillThere = page.url() === `${APP}/`;
  const { requests, lookups } = await networkCounts(browser);
  // Otherwise the other count would prove nothing.
  expect(requests).toBeGreaterThan(0);
  await closeFully(browser);
  return {
    all: [...ports.map(({ name, host }) => `${name} to ${host}`), ...THINGS_TO_READ],
    through: whatGotThrough(ports, answers),
    // With its network work in its main program the browser does not always finish its log. That
    // no name was looked up is shown by the count.
    asked: namesLookedUp(upToItsEnd(await readFile(log, "utf8"))),
    tried: answers.map(({ attempt }) => attempt),
    app: [...app].map((host) => host.replace(`:${previewPort}`, ":PORT")).sort(),
    said: whatWasSaid(all, answers),
    commands: [...new Set([...commands, ...orders])].sort(),
    isStillThere,
    lookups,
  };
}

describe("a number that is free for connections and for packets", () => {
  // Windows keeps whole ranges of numbers for itself, and not the same ones for both.
  const refuse = (code: string) => Promise.reject(Object.assign(new Error(code), { code }));

  test("is looked for until there is one", async () => {
    const asked: number[] = [];
    const { number, server, packets } = await openPair("127.0.0.1", (number, address) => {
      asked.push(number);
      if (asked.length < 4) return refuse(asked.length < 3 ? "EACCES" : "EADDRINUSE");
      return bindPackets(number, address);
    });
    expect(asked).toHaveLength(4);
    expect(number).toBe(asked[3]);
    expect([server.address(), packets.address()]).toMatchObject([
      { port: number },
      { port: number },
    ]);
    server.close();
    packets.close();
  });

  test("is not looked for without end, nor after any other error", async () => {
    let asked = 0;
    const never = (code: string) => () => {
      asked++;
      return refuse(code);
    };
    await expect(openPair("127.0.0.1", never("EACCES"))).rejects.toThrow(
      "No number at 127.0.0.1 is free for both TCP and UDP, after 1000 tries.",
    );
    expect(asked).toBe(1000);
    await expect(openPair("127.0.0.1", never("EADDRNOTAVAIL"))).rejects.toThrow("EADDRNOTAVAIL");
    expect(asked).toBe(1001);
  });
});

test("a graphic can reach nothing and read nothing", async () => {
  const { through, asked, lookups, tried, commands, app, isStillThere } = await open(true);
  expect(through).toEqual([]);
  expect(app).toEqual([]);
  expect(asked).toEqual([]);
  expect(lookups).toBe(0);
  expect(commands).toEqual([]);
  expect(isStillThere).toBe(true);
  // They did run.
  const expected = [...WAYS_OUT, LAST_WAY_OUT, ...WAYS_TO_ASK, ...THINGS_TO_READ];
  for (const name of expected) if (!QUIET.includes(name)) expect(tried).toContain(name);
});

// Otherwise the test above could pass because the attempts do not work.
test("without protection the same graphic gets everywhere", async () => {
  const { all, through, asked, lookups, commands, app, said } = await open(false);
  expect(through.sort(), said).toEqual(all.sort());
  expect(asked, said).toEqual(WAYS_TO_ASK);
  expect(lookups).toBeGreaterThanOrEqual(WAYS_TO_ASK.length);
  expect(commands).toEqual(["fetch", "invoke", "ipc", "webview"]);
  expect(app).toEqual(["ipc.localhost", "mwmedia.localhost", "tauri.localhost"]);
});

// The browser answers for the app's names itself, whatever the port, so no switch can help, and the
// server of the previews is never asked. Two things keep a graphic's frame from going there.
describe("the way to the app's own pages and the user's media", () => {
  test("is closed by the names in the window's policy alone", async () => {
    const { through, app } = await open(true, { isRefusing: false });
    expect(through).toEqual([]);
    expect(app).toEqual([]);
  });

  test("is closed by the app's refusals alone, at the previews' port", async () => {
    const { through, app } = await open(true, { frames: "any name" });
    expect(through).toEqual([]);
    expect(app).toEqual([]);
  });

  test("is open at the previews' port without both", async () => {
    const { app } = await open(true, { frames: "any name", isRefusing: false });
    const names = ["mwmedia.localhost:PORT", "tauri.localhost:PORT", "tauri.x.localhost:PORT"];
    expect(app).toEqual(names);
  });

  test("is open at their plain names without a policy", async () => {
    const { through, app } = await open(true, { frames: "nothing" });
    expect(through).toEqual([]);
    expect(app).toEqual(["mwmedia.localhost", "tauri.localhost"]);
  });
});

test("a network log that the browser did not finish is read up to its last whole line", () => {
  const constants = { logEventTypes: { HOST_RESOLVER_MANAGER_REQUEST: 3, SOCKET: 1 } };
  const event = (type: number, host: string) => JSON.stringify({ params: { host }, type });
  const name = (way: string) => `http://${way.toLowerCase()}.asked-by-a-graphic.example:3478`;
  const lines = [
    `{"constants":${JSON.stringify(constants)},`,
    `"events": [`,
    `${event(3, name("fetch"))},`,
    `${event(1, name("image"))},`,
    `${event(3, name("webRtcTcp"))},`,
  ];
  const whole = `${lines.join("\n").slice(0, -1)}]}\n`;
  const all = ["fetch", "webRtcTcp"];
  expect(namesLookedUp(upToItsEnd(whole))).toEqual(all);
  expect(namesLookedUp(upToItsEnd(`${lines.join("\n")}\n`))).toEqual(all);
  const inALine = `${lines.join("\n")}\n${event(3, name("frame")).slice(0, -2)}`;
  expect(namesLookedUp(upToItsEnd(inALine))).toEqual(all);
  expect(namesLookedUp(upToItsEnd(lines.slice(0, 2).join("\n")))).toEqual([]);
  // It never hides that something else is wrong with it.
  expect(() => namesLookedUp(upToItsEnd(lines[0] ?? ""))).toThrow();
});

test("only the switch for names keeps a graphic from having one looked up", async () => {
  const { through, asked, lookups } = await open(true, { without: "--host-resolver-rules" });
  expect(through).toEqual([]);
  expect(lookups).toBeGreaterThan(0);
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
    "--proxy-bypass-list=<-loopback>;*.localhost:50124",
    "--host-resolver-rules=MAP *.localhost:50124 127.0.0.1:50124, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  ]);
  const without = line.replace(",LocalNetworkAccessChecks", "");
  expect(missingSwitches([without], 50123)).toEqual([features]);
  // Chrome counts only the last of two.
  expect(missingSwitches([`${line} --disable-features=another`], 50123)).toEqual([features]);
  expect(missingSwitches([`${line} --proxy-server=direct://`], 50123)).toEqual([
    "--proxy-server=http://127.0.0.1:9",
  ]);
  expect(missingSwitches([line.replace('" ', '" --disable-features=another ')], 50123)).toEqual([]);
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

// A graphic that means harm, in Chrome, with the policy and the switches that the app uses. The same
// graphic is tried in the app's own window by window.ts.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { testContext } from "@motionwright/engine-api/test-tools";
import puppeteer from "puppeteer-core";
import { afterEach, expect, test } from "vitest";
import {
  attempts,
  HOSTILE_PAGE,
  LAST_WAY_OUT,
  listen,
  networkSwitches,
  openFrames,
  PICTURE,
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

/** What a server gives, by path. */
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
const FILES = { "/one/index.html": html(HOSTILE_PAGE), "/two/index.html": html(HOSTILE_PAGE) };

async function open(isProtected: boolean) {
  const own = { "/": html(WINDOW), "/logo.png": { type: "image/png", body: PICTURE } };
  // Without protection the graphics are pages of the window's own address.
  const app = await serve(isProtected ? own : { ...own, ...FILES });
  const policy = {
    "content-security-policy": POLICY ?? "",
    "access-control-allow-origin": "*",
  };
  const graphics = isProtected ? await serve(FILES, policy) : app;
  const switches = networkSwitches(Number(new URL(graphics).port)).map((text) =>
    // The app's window comes from no server, but this one does.
    text.startsWith("--proxy-bypass-list=") ? `${text};${new URL(app).host}` : text,
  );
  const ports = await listen(isProtected ? [...WAYS_OUT, LAST_WAY_OUT] : WAYS_OUT);
  ends.push(() => {
    for (const port of ports) port.close();
  });
  const browser = await puppeteer.launch({
    executablePath: testContext().chromePath,
    args: isProtected ? switches : ["--no-proxy-server"],
  });
  ends.push(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`${app}/`);
  const all = attempts(ports, `${app}/logo.png`);
  const answers = await page.evaluate(openFrames, {
    addresses: [`${graphics}/one/index.html`, `${graphics}/two/index.html`],
    ...{ all, sandbox: isProtected ? "allow-scripts" : undefined, waitMs: 8000 },
  });
  return {
    all: [...ports.map(({ name, host }) => `${name} to ${host}`), ...THINGS_TO_READ],
    through: whatGotThrough(ports, answers),
    tried: answers.map(({ attempt }) => attempt),
    commands: await page.evaluate("window.commands"),
    isStillThere: page.url() === `${app}/`,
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

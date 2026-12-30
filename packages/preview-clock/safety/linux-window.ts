// Starts a built MotionWright on Linux and shows its screens in Chrome, over its real commands.
//
// There the app's own window is WebKit, which is not what users have and shows no live graphics. So
// that window is only a way to the app: the page in Chrome with its policy, every command, every event
// and the user's media come through it. Chrome has the switches of the app's window on Windows, and
// loads the graphics from the app's own server. What only WebView2 does is still left to the test on
// Windows.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import puppeteer, { type Browser, type Page, type Protocol } from "puppeteer-core";
import { APP_ADDRESSES, asTheAppSees, COUNTS_NETWORK, switchesFor } from "./kit.ts";

const APP = "http://tauri.localhost";
/** Where the window sends its orders on Windows. */
const ORDERS = "http://ipc.localhost";
const OPEN_LIMIT_MS = 60_000;
const END_LIMIT_MS = 30_000;

interface Internals {
  invoke(name: string, args: object): Promise<unknown>;
  transformCallback(callback: (event: unknown) => void): number;
}
type AppGlobals = { __TAURI_INTERNALS__: Internals; events: [number, unknown][] };
interface Found {
  status: number;
  headers: [string, string][];
  body: string;
}

/** The app, reached through WebDriver. */
async function startApp(program: string, home: string) {
  const port = await freePort();
  // The two variables make the app's window one that can be steered.
  const steered = { TAURI_AUTOMATION: "true", TAURI_WEBVIEW_AUTOMATION: "true" };
  const folders = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
  };
  const driver = spawn("WebKitWebDriver", [`--port=${port}`], {
    env: { ...process.env, ...folders, ...steered },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let output = "";
  driver.stderr.setEncoding("utf8").on("data", (text) => {
    output += text;
  });
  driver.on("error", (error) => {
    output += `WebKitWebDriver could not be started: ${error.message}\n`;
  });
  const call = async (method: string, path: string, body?: object): Promise<unknown> => {
    const response = await fetch(`http://127.0.0.1:${port}/session${path}`, {
      method,
      body: body && JSON.stringify(body),
    });
    const { value } = (await response.json()) as { value: { message?: string } };
    if (!response.ok) throw new Error(`${method} ${path}: ${value?.message}`);
    return value;
  };
  const answers = () =>
    fetch(`http://127.0.0.1:${port}/status`)
      .then(() => true)
      .catch(() => false);
  let session = "";
  let app: string | undefined;
  const stop = async () => {
    if (session) await call("DELETE", session).catch((error) => console.error(error.message));
    // Until then it writes in its folder.
    const end = Date.now() + END_LIMIT_MS;
    while (app && existsSync(`/proc/${app}`)) {
      if (Date.now() > end) throw new Error("The app did not end when its window was closed.");
      await sleep(50);
    }
    driver.kill();
  };
  try {
    const end = Date.now() + OPEN_LIMIT_MS;
    while (!(await answers())) {
      if (driver.exitCode !== null || Date.now() > end) throw new Error("No WebKitWebDriver.");
      await sleep(100);
    }
    const options = { binary: resolve(program), args: [] };
    const capabilities = { alwaysMatch: { "webkitgtk:browserOptions": options } };
    const { sessionId } = (await call("POST", "", { capabilities })) as { sessionId: string };
    session = `/${sessionId}`;
    app = readFileSync(`/proc/${driver.pid}/task/${driver.pid}/children`, "utf8").split(" ")[0];
  } catch (error) {
    await stop();
    throw new Error(`The app did not start.\n${output}`, { cause: error });
  }
  return {
    stop,
    id: Number(app),
    /** Ends it at once, as a crash does. */
    kill: () => process.kill(Number(app), "SIGKILL"),
    words: () => output,
    go: (url: string) => call("POST", `${session}/url`, { url }),
    /** Runs a function in the app's own window. */
    async run<Args extends unknown[], T>(
      work: (...args: Args) => T | Promise<T>,
      ...args: Args
    ): Promise<T> {
      const script = `const [args, done] = arguments;
        (async () => (${work})(...args))().then((value) => done({ value: value ?? null }),
          (reason) => done({ reason: String(reason) }));`;
      const answer = await call("POST", `${session}/execute/async`, { script, args: [args] });
      const { value, reason } = answer as { value: T; reason?: string };
      if (reason !== undefined) throw reason;
      return value;
    },
  };
}
type RealApp = Awaited<ReturnType<typeof startApp>>;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  await new Promise((done) => server.close(done));
  return typeof address === "object" ? (address?.port ?? 0) : 0;
}

/** Runs in the app's window. */
const giveOrder = (name: string, args: object) => {
  const { __TAURI_INTERNALS__: app } = window as unknown as AppGlobals;
  return app.invoke(name, args);
};
/** Runs in the app's window: from now on it keeps this event, for the listener with this number. */
const keepEvents = (args: { event: string; target: object; handler: number }) => {
  const globals = window as unknown as AppGlobals;
  globals.events ??= [];
  const app = globals.__TAURI_INTERNALS__;
  const handler = app.transformCallback((event) => globals.events.push([args.handler, event]));
  return app.invoke("plugin:event|listen", { ...args, handler });
};
/** Runs in the app's window. */
const takeEvents = () => (window as unknown as AppGlobals).events?.splice(0) ?? [];
/** Runs in the app's window. */
const read = async (url: string, range?: string): Promise<Found> => {
  const response = await fetch(url, { headers: range ? { range } : {} });
  const bytes = new Uint8Array(await response.arrayBuffer());
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return { status: response.status, headers: [...response.headers], body: btoa(text) };
};

/** Runs in Chrome before each page: what Tauri puts there, but only in the window itself. */
const beTauri = (orders: string, key: string) => {
  if (window !== top) return;
  type Listener = (event: unknown) => void;
  const listeners = new Map<number, Listener>();
  let last = 0;
  const label = { label: "main" };
  Object.assign(window, {
    __TAURI_INTERNALS__: {
      metadata: { currentWindow: label, currentWebview: { ...label, windowLabel: "main" } },
      async invoke(name: string, args = {}) {
        const response = await fetch(`${orders}/${encodeURIComponent(name)}`, {
          method: "POST",
          headers: { "Tauri-Invoke-Key": key },
          body: JSON.stringify(args),
        });
        const answer = await response.json();
        if (!response.ok) throw answer;
        return answer;
      },
      transformCallback(listener: Listener) {
        listeners.set(++last, listener);
        return last;
      },
      unregisterCallback: (id: number) => listeners.delete(id),
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    hearEvents(events: [number, unknown][]) {
      for (const [id, event] of events) listeners.get(id)?.(event);
    },
  });
};

/** On Windows the addresses of the user's files are written in another way. */
const asOnWindows = <T>(value: T): T =>
  JSON.parse(JSON.stringify(value ?? null).replaceAll("mwmedia://", "http://mwmedia."));

/** Passes an order on if it came with the key. */
async function passOn(app: RealApp, key: string, request: Protocol.Network.Request) {
  const answer = (status: number, value: unknown): Found => ({
    ...{ status, headers: [["content-type", "application/json"]] },
    body: Buffer.from(JSON.stringify(value ?? null)).toString("base64"),
  });
  if (request.method === "OPTIONS") return answer(200, null);
  if (request.method !== "POST") return answer(405, null);
  if (new Headers(request.headers).get("tauri-invoke-key") !== key) return answer(403, "No key.");
  const name = decodeURIComponent(new URL(request.url).pathname.slice(1));
  const args = JSON.parse(request.postData ?? "{}");
  try {
    const isListening = name === "plugin:event|listen";
    const work = isListening ? app.run(keepEvents, args) : app.run(giveOrder, name, args);
    return answer(200, asOnWindows(await work));
  } catch (reason) {
    return answer(500, String(reason));
  }
}

/**
 * Gives every frame in Chrome what it would get inside the browser on Windows: the app's pages with
 * their policy, the user's media, and the way for the orders. As there, all that begins with one of
 * these names is asked of the app, whatever comes after.
 */
async function answerInside(browser: Browser, app: RealApp, key: string): Promise<void> {
  const session = await browser.target().createCDPSession();
  session.on("Fetch.requestPaused", async ({ requestId, request }) => {
    const { scheme, authority, pathname } = asTheAppSees(request.url) ?? {};
    const range = request.headers.Range ?? request.headers.range;
    try {
      const { status, headers, body } =
        scheme === "ipc"
          ? await passOn(app, key, request)
          : await app.run(read, `${scheme}://${authority}${pathname}`, range);
      const kept = headers.filter(([name]) => !name.startsWith("access-control-"));
      // Whoever may ask at all may read it, so only the policies are in the way.
      const open = ["origin", "headers"].map((what) => [`access-control-allow-${what}`, "*"]);
      const responseHeaders = [...kept, ...open].map(([name = "", value = ""]) => ({
        name,
        value,
      }));
      const answer = { requestId, responseCode: status, responseHeaders, body };
      await session.send("Fetch.fulfillRequest", answer);
    } catch {
      // The app refused, and then its window may not read the answer. Or one of the two is gone.
      const refusal = { requestId, responseCode: 403 };
      await session.send("Fetch.fulfillRequest", refusal).catch(() => {});
    }
  });
  const patterns = APP_ADDRESSES.map((urlPattern) => ({ urlPattern }));
  await session.send("Fetch.enable", { patterns });
}

/** Runs in the app's window. */
const findStyle = () => document.querySelector<HTMLLinkElement>("link[rel=stylesheet]")?.href;

/**
 * The counterpart of `openApp` in real-window.ts. `home` is the user's own folder. Without one, it is
 * a new one that is deleted at the end.
 */
export function openAppOnLinux(
  program: string,
  { netLog, home: given }: { netLog?: string; home?: string } = {},
) {
  const home = given ?? mkdtempSync(join(tmpdir(), "mw-home-"));
  let id = 0;
  let kill = () => {};
  const appData = join(home, "data", "org.motionwright.desktop");
  const command = async <T>(page: Page, name: string, args: object = {}): Promise<T> =>
    (await page.evaluate(
      (name, args) => {
        const { __TAURI_INTERNALS__: app } = window as unknown as AppGlobals;
        return app.invoke(name, args).catch((reason) => {
          throw new Error(`${name}: ${reason}`);
        });
      },
      name,
      args,
    )) as T;

  async function withPage(work: (page: Page, browser: Browser) => Promise<void>): Promise<void> {
    let app: RealApp | undefined;
    let browser: Browser | undefined;
    let isOver = false;
    let passingOn: Promise<void> | undefined;
    try {
      app = await startApp(program, home);
      const real = app;
      id = real.id;
      kill = real.kill;
      // Its own screens would open the project too. A style is a page without any, and without a
      // policy, so it may ask the app for its pages.
      const style = await app.run(findStyle);
      if (!style) throw new Error("The app has no screens. Build them, and then the app.");
      await app.go(style);
      const previewPort = Number(readFileSync(join(appData, "preview-port"), "utf8"));
      browser = await puppeteer.launch({
        executablePath: process.env.MW_CHROME_PATH,
        args: [
          ...switchesFor(previewPort),
          ...(netLog ? [`--log-net-log=${netLog}`, `--enable-features=${COUNTS_NETWORK}`] : []),
        ],
        defaultViewport: { width: 1280, height: 800 },
      });
      const page = await browser.newPage();
      const key = randomUUID();
      await page.evaluateOnNewDocument(beTauri, ORDERS, key);
      await answerInside(browser, app, key);
      await page.goto(`${APP}/`);
      passingOn = (async () => {
        while (!isOver) {
          const events = asOnWindows(await real.run(takeEvents));
          if (events.length > 0) {
            await page.evaluate((events) => {
              const { hearEvents } = window as unknown as { hearEvents(all: unknown[]): void };
              hearEvents(events);
            }, events);
          }
          await sleep(50);
        }
      })();
      // It is waited for only at the end. Until then the work says what went wrong.
      passingOn.catch(() => {});
      await work(page, browser);
    } catch (error) {
      if (app) console.error(app.words());
      throw error;
    } finally {
      isOver = true;
      await passingOn?.catch(() => {});
      await browser?.close();
      await app?.stop();
      if (!given) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }

  return {
    ...{ appData, command, withPage },
    /** The number of its process, and 0 before it has started. */
    id: () => id,
    kill: () => kill(),
  };
}

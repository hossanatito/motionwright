// Parts shared by the conformance suite and this package's own tests: finding Chrome and FFmpeg,
// and opening a preview page the way the app does.
import { mkdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, extname, join, resolve, sep } from "node:path";
import puppeteer, { type Browser, type Frame, type Page } from "puppeteer-core";
import type { EngineContext, PreparedPreview, Size } from "./types.js";

/**
 * How long a test waits for Chrome, in milliseconds. A computer whose disk is busy with other work
 * can stand still for 40 seconds.
 */
const PATIENCE = 90_000;

/**
 * A context for test runs, with the Chrome and FFmpeg found on this machine. `MW_CHROME_PATH` and
 * `MW_FFMPEG_PATH` win; otherwise the usual system places are searched. Throws, naming what is
 * missing, rather than letting tests skip.
 */
export function testContext(): EngineContext {
  const missing: string[] = [];
  const need = (name: string, variable: string, found: string | undefined) => {
    if (found === undefined) {
      const wrong = process.env[variable];
      missing.push(
        wrong
          ? `${name}: ${variable} points at ${wrong}, which is not a file`
          : `${name}: not found; install it or set ${variable}`,
      );
    }
    return found ?? "";
  };
  const chosen = (variable: string, search: () => string | undefined) => {
    const path = process.env[variable];
    return path ? [path].find(isFile) : search();
  };

  const chromePath = need(
    "Chrome",
    "MW_CHROME_PATH",
    chosen("MW_CHROME_PATH", () => chromePlaces().find(isFile)),
  );
  const ffmpegPath = need(
    "FFmpeg",
    "MW_FFMPEG_PATH",
    chosen("MW_FFMPEG_PATH", () => onPath("ffmpeg")),
  );
  // FFmpeg builds ship ffprobe beside ffmpeg.
  const ffprobePath = need(
    "ffprobe",
    "MW_FFPROBE_PATH",
    chosen(
      "MW_FFPROBE_PATH",
      () => [join(dirname(ffmpegPath), executable("ffprobe"))].find(isFile) ?? onPath("ffprobe"),
    ),
  );
  if (missing.length > 0) {
    throw new Error(`The engine tests need real tools.\n${missing.join("\n")}`);
  }
  // Empty, as the fonts belong to the app. An engine that needs them puts its own folder here.
  const fontsDir = join(tmpdir(), "motionwright-no-fonts");
  mkdirSync(fontsDir, { recursive: true });
  const paths = { chromePath, ffmpegPath, ffprobePath, fontsDir, workDir: tmpdir() };
  return { ...paths, log() {}, logGraphic() {} };
}

function chromePlaces(): string[] {
  if (process.platform === "win32") {
    return ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"].flatMap((variable) => {
      const base = process.env[variable];
      return base ? [join(base, "Google", "Chrome", "Application", "chrome.exe")] : [];
    });
  }
  if (process.platform === "darwin") {
    return ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
  }
  return ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].flatMap(
    (name) => onPath(name) ?? [],
  );
}

function executable(name: string): string {
  return process.platform === "win32" ? `${name}.exe` : name;
}

function onPath(name: string): string | undefined {
  return (process.env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .map((folder) => join(folder, executable(name)))
    .find(isFile);
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

/**
 * Starts Chrome with no way out to the network. `127.0.0.1` still works. Aborting `signal` ends it
 * and all its programs at once, also while it is still starting. `profile` is a folder for its
 * files, which the caller deletes; without one, a temporary folder is made and deleted.
 */
export function launchChrome(
  chromePath: string,
  { signal, profile, args = [] }: { signal?: AbortSignal; profile?: string; args?: string[] } = {},
): Promise<Browser> {
  return puppeteer.launch({
    executablePath: chromePath,
    signal,
    userDataDir: profile,
    // Nothing uses the first page, and a Chrome that ends during this wait is not noticed.
    waitForInitialPage: false,
    timeout: PATIENCE,
    // The page's own policy is not enough: a preconnect link, WebRTC and a refused navigation all
    // still reach the network.
    args: [
      // Nothing listens on the discard port.
      "--proxy-server=http://127.0.0.1:9",
      // WebRTC's UDP goes around a proxy unless told not to. Both are needed: full Chrome knows only
      // the first, the headless shell only the second, and each ignores the other without a word.
      "--webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      // WebRTC looks up the names of its TCP servers itself, and a name can carry data out.
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      // For a name that ends in ".local", WebRTC would still ask every computer nearby for the
      // "~NOTFOUND" that the rule makes of it.
      "--disable-features=WebRtcHideLocalIpsWithMdns",
      ...args,
    ],
  });
}

/**
 * A switch for `lookupsBy`. Chrome tells only of the counts of its main program, so this has it do
 * its network work there, and not in a program beside it.
 */
export const COUNTS_LOOKUPS = "--enable-features=NetworkServiceInProcess2";

/**
 * How many lookups of names Chrome has begun, if it was started with `COUNTS_LOOKUPS`. Its network
 * log cannot tell: it says nothing of a lookup for WebRTC that Chrome leaves to the system, as the
 * headless shell always does. Chrome counts a name as it looks for it among those it knows already,
 * which comes before it asks anyone. An address does not get that far, nor does a name that
 * Chrome's switches refuse.
 */
export async function lookupsBy(chrome: Browser): Promise<number> {
  const name = "Net.DNS.HostCache.Lookup";
  const session = await chrome.target().createCDPSession();
  const { histograms } = await session.send("Browser.getHistograms", { query: name });
  await session.detach();
  return histograms.find((one) => one.name === name)?.count ?? 0;
}

/** The policy the app serves graphics under: everything from the graphic's own address, no more. */
const GRAPHIC_POLICY = [
  "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
];

const TYPES: Record<string, string> = {
  ".css": "text/css",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript",
  ".json": "application/json",
  ".mjs": "text/javascript",
  ".otf": "font/otf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

export type PreviewEvent =
  | { type: "ready"; length: number }
  | { type: "shown"; frame: number }
  | { type: "problem"; message: string };

const REPORT_PATH = "/blocked-by-policy";

export type OpenPreview = Awaited<ReturnType<typeof openPreview>>;

/**
 * Opens a prepared preview as the editor does: in an isolated frame, served from its own folder
 * with no other network access, and driven by `connectPreview`. A file is answered only once what
 * `hold` gives for its path has ended.
 */
export async function openPreview(
  browser: Browser,
  preview: PreparedPreview,
  size: Size,
  { hold }: { hold?: (path: string) => Promise<void> | undefined } = {},
) {
  /** What the page tried to load from outside its folder, or asked for and did not get. */
  const refused: string[] = [];

  const graphic = await serve(async (path) => {
    await hold?.(path);
    const file = resolve(preview.root, `.${path}`);
    if (!file.startsWith(resolve(preview.root) + sep) || !isFile(file)) {
      if (path !== "/favicon.ico") refused.push(`${path} (not in the preview folder)`);
      return undefined;
    }
    return {
      body: await readFile(file),
      headers: {
        "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
        "content-security-policy": [...GRAPHIC_POLICY, `report-uri ${REPORT_PATH}`].join("; "),
        // An isolated frame has no address of its own, so its fonts and modules need this.
        "access-control-allow-origin": "*",
      },
    };
  }, refused);

  const entry = preview.entry.split("/").map(encodeURIComponent).join("/");
  const host = await serve(async (path): Promise<Answer> => {
    if (path === "/follow-host.js") {
      return {
        body: await browserScript("follow-host"),
        headers: { "content-type": "text/javascript" },
      };
    }
    return {
      body: hostPage(`${graphic.address}/${entry}`, size),
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `frame-src ${graphic.address}; report-uri ${REPORT_PATH}`,
      },
    };
  }, refused);

  const page = await browser.newPage();
  const requests = noteRequests(page);
  await page.setViewport(size);
  await page.goto(`${host.address}/`, { timeout: PATIENCE });

  const events = async () => {
    const seen = await page.evaluate(
      () => (globalThis as unknown as { events?: PreviewEvent[] }).events,
    );
    if (seen) return seen;
    throw new Error(`The page around the preview did not start. ${await stateOf(page, requests)}`);
  };

  const waitFor = async (
    what: string,
    test: (event: PreviewEvent) => boolean,
    limit = PATIENCE,
  ) => {
    const end = Date.now() + limit;
    for (;;) {
      const seen = await events();
      if (seen.some(test)) return;
      if (Date.now() > end) {
        throw new Error(
          `The preview page did not say "${what}" within ${limit / 1000} seconds. ` +
            `It said: ${JSON.stringify(seen)}. Refused requests: ${JSON.stringify(refused)}. ` +
            (await stateOf(page, requests)),
        );
      }
      await new Promise((done) => setTimeout(done, 20));
    }
  };

  return {
    page,
    refused,
    events,
    waitForReady: () => waitFor("ready", (event) => event.type === "ready"),
    waitForShown: (frame: number) =>
      waitFor(`shown ${frame}`, (event) => event.type === "shown" && event.frame === frame),
    waitForProblem: () => waitFor("problem", (event) => event.type === "problem"),
    show: (...frames: number[]) =>
      page.evaluate((list) => {
        const { preview } = globalThis as unknown as { preview: { show(frame: number): void } };
        for (const frame of list) preview.show(frame);
      }, frames),
    async close() {
      await page.close();
      await Promise.all([graphic.close(), host.close()]);
    },
  };
}

/** What becomes of each request of a page and its frames, from now on. */
function noteRequests(page: Page): () => string[] {
  const all = new Map<unknown, string>();
  const note = (request: { url(): string }, what: unknown) =>
    all.set(request, `${request.url().slice(0, 200)}: ${what}`);
  page.on("request", (request) => note(request, "not answered"));
  page.on("response", (answer) => note(answer.request(), `${answer.status()}, but not all of it`));
  page.on("requestfinished", (request) => note(request, request.response()?.status()));
  page.on("requestfailed", (request) => note(request, request.failure()?.errorText));
  return () => [...all.values()];
}

/** Runs in a page. It is text, as the helper builds this file without the names that a browser has. */
const LOOK = `(async () => {
  const drawn = new Promise((done) => requestAnimationFrame(() => done(true)));
  const late = new Promise((done) => setTimeout(done, 1000, false));
  return {
    address: location.href,
    readyState: document.readyState,
    visibility: document.visibilityState,
    waitsForFiles: window.motionwright?.waitsForFiles?.(),
    draws: await Promise.race([drawn, late]),
  };
})()`;

/** What can be told of a preview that does not do what it should: the page around it and its own. */
async function stateOf(page: Page, requests: () => string[]): Promise<string> {
  const ask = (frame: Frame) => {
    const answer = frame.evaluate(LOOK);
    const silence = new Promise((done) => setTimeout(done, 5000, "It does not answer."));
    return Promise.race([answer.catch(String), silence]);
  };
  const processes = async () => {
    const session = await page.browser().target().createCDPSession();
    const { processInfo } = await session.send("SystemInfo.getProcessInfo");
    await session.detach();
    return processInfo.map(({ type, id, cpuTime }) => `${type} ${id}: ${cpuTime.toFixed(1)} s`);
  };
  const state = {
    requests: requests(),
    pages: await Promise.all(page.frames().map(ask)),
    processes: await processes().catch(String),
  };
  return `State: ${JSON.stringify(state, null, 1)}`;
}

function hostPage(address: string, size: Size): string {
  return `<!doctype html>
<style>body { margin: 0 } iframe { display: block; border: 0 }</style>
<iframe sandbox="allow-scripts" width="${size.width}" height="${size.height}"></iframe>
<script type="module">
  import { connectPreview } from "./follow-host.js";
  const frame = document.querySelector("iframe");
  globalThis.events = [];
  globalThis.preview = connectPreview(frame, {
    onReady: (length) => {
      events.push({ type: "ready", length });
      globalThis.whenReady?.();
    },
    onShown: (frame) => events.push({ type: "shown", frame }),
    onProblem: (message) => events.push({ type: "problem", message }),
  });
  frame.src = ${JSON.stringify(address)};
</script>`;
}

/** One of the follow files as plain JavaScript. They are written so that dropping types is enough. */
export async function browserScript(name: "follow-page" | "follow-host"): Promise<string> {
  return stripTypeScriptTypes(await readFile(new URL(`./${name}.ts`, import.meta.url), "utf8"));
}

interface Answer {
  body: string | Uint8Array;
  headers: Record<string, string>;
}

async function serve(
  answer: (path: string) => Promise<Answer | undefined>,
  refused: string[],
): Promise<{ address: string; close(): Promise<void> }> {
  const server = createServer(async (request, response) => {
    try {
      const path = decodeURIComponent(new URL(request.url ?? "/", "http://local").pathname);
      if (path === REPORT_PATH) {
        let text = "";
        for await (const chunk of request) text += chunk;
        const report = JSON.parse(text)["csp-report"];
        refused.push(`${report["blocked-uri"]} (${report["violated-directive"]})`);
        response.writeHead(204).end();
        return;
      }
      const found = await answer(path);
      response.writeHead(found ? 200 : 404, found?.headers).end(found?.body);
    } catch (error) {
      refused.push(`${request.url} (${error})`);
      response.writeHead(500).end(String(error));
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    address: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

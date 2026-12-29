import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import type { EngineContext, GraphicTarget } from "@motionwright/engine-api";
import puppeteer, { type HTTPRequest, type Page } from "puppeteer-core";
import { type Job, throwIfCancelled } from "./job.ts";
import { ENTRY } from "./page.ts";
import { ADDRESS, GraphicFault, type PageProblem } from "./problems.ts";

/** What page/start.js offers in every page. */
export interface GraphicPage {
  motionwright: {
    problems: PageProblem[];
    ready(limit: number): Promise<PageProblem | undefined>;
    length(): number;
    show(frame: number): Promise<void>;
    variables(): string | null;
  };
}

/** How long a graphic may take to load, and then to get ready, in milliseconds. */
const LOAD_LIMIT = 15_000;

/** The same rules the app gives a preview: everything from the graphic's own folder, no more. */
const POLICY = [
  "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "sandbox allow-scripts",
].join("; ");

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

/**
 * Closes the ways out to the network that a page's own rules leave open. Even this computer's own
 * addresses are out of reach, as `answer` supplies all that a page needs.
 */
const NO_NETWORK = [
  // Nothing listens on the discard port. Without the second switch, this computer's own addresses
  // would go around the proxy.
  "--proxy-server=http://127.0.0.1:9",
  "--proxy-bypass-list=<-loopback>",
  // WebRTC's UDP goes around a proxy unless told not to.
  "--webrtc-ip-handling-policy=disable_non_proxied_udp",
  // WebRTC looks up the names of its TCP servers itself, and a name can carry data out.
  "--host-resolver-rules=MAP * ~NOTFOUND",
];

/**
 * Opens a folder made by `buildPage` in a Chrome of its own, waits until the graphic can be drawn,
 * and ends that Chrome with the job. Rejects with a `GraphicFault` if the graphic never gets ready.
 */
export async function withGraphic<T>(
  ctx: EngineContext,
  job: Job,
  root: string,
  { size, scale = 1 }: Pick<GraphicTarget, "size" | "scale">,
  use: (page: Page) => Promise<T>,
): Promise<T> {
  throwIfCancelled(job.signal);
  // Chrome is ended by the signal and never asked to close, since on Windows it can agree to and
  // then stay. Nothing is lost, as its profile is thrown away.
  const browser = await puppeteer.launch({
    executablePath: ctx.chromePath,
    signal: job.signal,
    userDataDir: join(job.folder, "chrome"),
    // Nothing uses the first page, and a Chrome that ends during this wait is not noticed.
    waitForInitialPage: false,
    args: [...NO_NETWORK, "--disable-lcd-text", "--font-render-hinting=none"],
  });
  const ended = programEnd(browser.process() as ChildProcess);
  job.programs.push(ended);

  const work = async () => {
    const page = await browser.newPage();
    await page.setViewport({ ...size, deviceScaleFactor: scale });
    page.on("console", (message) => {
      if (!["error", "warn"].includes(message.type())) return;
      ctx.log(`Graphic: ${message.text()} (${message.location().url ?? "no address"})`);
    });
    await page.setRequestInterception(true);
    // A page that is going away can no longer be answered, which is no trouble.
    page.on("request", (request) => void answer(root, request).catch(() => {}));
    await inTime(page.goto(ADDRESS + ENTRY, { timeout: 0 }));
    const problem = await inTime(
      page.evaluate(
        (limit) => (globalThis as unknown as GraphicPage).motionwright.ready(limit),
        LOAD_LIMIT,
      ),
    );
    if (problem) throw new GraphicFault(problem);
    return use(page);
  };
  const gone = async () => {
    await ended;
    throw new Error("Chrome ended before the work was done");
  };
  // Puppeteer does not always notice that Chrome has ended: opening a page then takes it 30
  // seconds to give up.
  return Promise.race([work(), gone()]);
}

/** Gives up on a page that is stuck, as in a loop that never ends. */
async function inTime<T>(step: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    const message = "The graphic did not finish loading. One of its scripts may never end.";
    // A little longer than the page gives itself, as its own answer says more.
    timer = setTimeout(
      () => reject(new GraphicFault({ kind: "graphic", message })),
      LOAD_LIMIT + 1000,
    );
  });
  return Promise.race([step, late]).finally(() => clearTimeout(timer));
}

/** Answers a request with a file from `root`, and refuses all others. */
async function answer(root: string, request: HTTPRequest): Promise<void> {
  const url = request.url();
  // These are inside the page already.
  if (/^(data|blob):/.test(url)) return request.continue();
  if (!url.startsWith(ADDRESS)) return request.abort("blockedbyclient");
  const file = resolve(root, `.${decodeURIComponent(new URL(url).pathname)}`);
  const body = file.startsWith(resolve(root) + sep) ? await readFile(file).catch(() => null) : null;
  if (body === null) return request.respond({ status: 404 });
  return request.respond({
    status: 200,
    contentType: TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
    headers: {
      "content-security-policy": POLICY,
      // A sandboxed page has no address of its own, so its fonts and modules need this.
      "access-control-allow-origin": "*",
    },
    body,
  });
}

async function programEnd(program: ChildProcess): Promise<void> {
  if (program.exitCode === null && program.signalCode === null) await once(program, "exit");
}

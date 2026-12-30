import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { EngineContext, GraphicProblem, GraphicTarget } from "@motionwright/engine-api";
import puppeteer, { type HTTPRequest, type Page } from "puppeteer-core";
import { type Fault, ScriptFaults } from "./faults.ts";
import { fileInside } from "./files.ts";
import { type Job, throwIfCancelled } from "./job.ts";
import { Loading } from "./loading.ts";
import { ENTRY } from "./page.ts";
import { Painter, PainterStopped } from "./painter.ts";
import { Patience } from "./patience.ts";
import {
  ADDRESS,
  faultOfPage,
  GraphicFault,
  type PageProblem,
  PlainError,
  pathOf,
} from "./problems.ts";

/** What page/start.js offers in every page. */
export interface GraphicPage {
  motionwright: {
    problems: PageProblem[];
    ready(): Promise<PageProblem | undefined>;
    giveUp(message?: string): void;
    length(): number;
    show(frame: number): Promise<PageProblem | undefined>;
    variables(): string | null;
    transition(): Promise<string | undefined>;
  };
}

/** A graphic that is ready to be drawn. */
export interface OpenGraphic {
  page: Page;
  /** The page's folder. */
  root: string;
  faults: ScriptFaults;
  patience: Patience;
  painter: Painter;
}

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
  // WebRTC's UDP goes around a proxy unless told not to. Both are needed: full Chrome knows only the
  // first, the headless shell only the second, and each ignores the other without a word.
  "--webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  // WebRTC looks up the names of its TCP servers itself, and a name can carry data out.
  "--host-resolver-rules=MAP * ~NOTFOUND",
  // For a name that ends in ".local", WebRTC would still ask every computer nearby for the
  // "~NOTFOUND" that the rule makes of it.
  "--disable-features=WebRtcHideLocalIpsWithMdns",
];

/** Makes a picture of a page show it as it is, and the same on every machine. */
const SAME_EACH_TIME = [
  "--disable-lcd-text",
  "--font-render-hinting=none",
  // Chrome would first draw a frame without its large pictures, and add them when it has time.
  "--disable-checker-imaging",
];

/**
 * Opens a folder made by `buildPage` in a Chrome of its own, waits until the graphic can be drawn,
 * and ends that Chrome with the job. Rejects with a `GraphicFault` if the graphic never gets ready.
 * `isDrawn` is for a graphic that `drawFrame` is to draw.
 */
export async function withGraphic<T>(
  ctx: EngineContext,
  job: Job,
  root: string,
  {
    size,
    scale = 1,
    isDrawn = false,
  }: Pick<GraphicTarget, "size" | "scale"> & { isDrawn?: boolean },
  use: (graphic: OpenGraphic) => Promise<T>,
): Promise<T> {
  throwIfCancelled(job.signal);
  const loading = new Loading((text) => ctx.logGraphic(text));
  const patience = new Patience(ctx, job.signal, loading, root);
  job.signal.addEventListener("abort", () => loading.end());
  // Chrome is ended by the signal and never asked to close, since on Windows it can agree to and
  // then stay. Nothing is lost, as its profile is thrown away.
  const starting = puppeteer.launch({
    executablePath: ctx.chromePath,
    signal: job.signal,
    userDataDir: join(job.folder, "chrome"),
    // Nothing uses the first page, and a Chrome that ends during this wait is not noticed.
    waitForInitialPage: false,
    // `patience` gives up instead, after longer.
    timeout: 0,
    args: [...NO_NETWORK, ...SAME_EACH_TIME],
    logger: loading.logger,
  });
  const launching = starting.catch((error) => {
    if (!job.signal.aborted) {
      ctx.log(`Chrome did not start: ${ctx.chromePath}`);
      ctx.logGraphic(String(error));
    }
    throw new PlainError("Chrome did not start, so the graphic could not be drawn.");
  });
  const ended = launching.then((browser) => programEnd(browser.process() as ChildProcess));
  // It ends by itself if it never starts.
  job.programs.push(ended.catch(() => {}));
  const browser = await patience.wait(launching, { during: "starting Chrome" });
  // Puppeteer would give up on a new page after 30 seconds.
  const waitForTarget = browser.waitForTarget.bind(browser);
  browser.waitForTarget = (found, options) => waitForTarget(found, { timeout: 0, ...options });

  const openEmptyPage = async () => {
    const page = await browser.newPage();
    await page.setViewport({ ...size, deviceScaleFactor: scale });
    page.on("console", (message) => {
      if (!["error", "warn"].includes(message.type())) return;
      ctx.logGraphic(`${message.text()} (${message.location().url ?? "no address"})`);
    });
    const faults = await ScriptFaults.watch(page);
    await page.setRequestInterception(true);
    page.on("pageerror", (error) => {
      ctx.logGraphic(`${error instanceof Error ? (error.stack ?? error) : error}`);
    });
    page.on("request", async (request) => {
      // A page that is going away can no longer be answered, which is no trouble.
      await answer(root, request).catch(() => request.abort().catch(() => {}));
      if (request.isInterceptResolutionHandled()) loading.answer(request.url());
    });
    return { page, faults };
  };
  let painter: Painter | undefined;
  const began = performance.now();
  const work = async () => {
    const opened = patience.wait(openEmptyPage(), { during: "opening an empty page" });
    const { page, faults } = await opened;
    painter = new Painter(page, (text) => ctx.log(text));
    if (isDrawn) await patience.wait(painter.watch(), { during: "drawing an empty page" });
    patience.watch(page, faults);
    // A fault that is known may well be why the page is stuck, and says more than that it is.
    const late = () =>
      faults.known[0]?.problem ??
      "The graphic did not finish loading. One of its scripts may never end.";
    loading.start();
    const opening = page.goto(ADDRESS + ENTRY, { timeout: 0 });
    await patience.wait(opening, { during: "opening its page", late });
    const problem = await patience.wait(
      page.evaluate(() => (globalThis as unknown as GraphicPage).motionwright.ready()),
      { during: "getting ready to be drawn", late, canGiveUp: true },
    );
    // Of a script that failed, Chrome knows more than the page does.
    const asking = () =>
      patience.wait(faults.all(), { during: "telling which script failed", late });
    const [fault] = problem?.kind === "script" ? await asking() : [];
    if (problem) throw await faultOfPage(fault?.problem ?? problem, root);
    return use({ page, root, faults, patience, painter });
  };
  const log = async (error: unknown) => {
    const failedAt = performance.now();
    // Whatever else went wrong, the end of what draws may be why.
    const isKnown = error instanceof PainterStopped || job.signal.aborted;
    const why = !isKnown && (await painter?.mayHaveStopped()) ? painter?.stopped : error;
    if (why instanceof PainterStopped) {
      ctx.log(`Chrome's drawing part had ended, noticed ${why.noticed}`);
      if (why !== error) {
        ctx.log("Something else had failed first");
        if (!(error instanceof GraphicFault)) ctx.logGraphic(String(error));
      }
    } else if (isDrawn && painter && !(error instanceof PlainError || job.signal.aborted)) {
      const after = ((failedAt - began) / 1000).toFixed(1);
      ctx.log(
        `Chrome failed ${painter.when}, after ${after} s. Its drawing part is not known to have ended`,
      );
    }
    // The user is not told what the page or its scripts said.
    if (error instanceof GraphicFault) ctx.logGraphic(inFull(error.problem));
    throw why;
  };
  const gone = async () => {
    await ended;
    if (!job.signal.aborted) {
      const { exitCode, signalCode } = browser.process() ?? {};
      ctx.log(`Chrome ended before the work was done: exit code ${exitCode ?? signalCode}`);
    }
    throw new PlainError("Chrome stopped before the graphic was drawn.");
  };
  // Puppeteer does not always notice that Chrome has ended: opening a page then takes it 30
  // seconds to give up.
  return Promise.race([work().catch(log), gone()]);
}

/** Fails if a script has failed already, even if the graphic can be drawn without it. */
export async function checkStart({ root, faults, patience }: OpenGraphic): Promise<void> {
  const during = "telling whether a script failed";
  await stopFor(await patience.wait(faults.thrown(), { during, late: () => NO_ANSWER }), root);
}

/** Fails if something has gone wrong that no `drawFrame` stopped for. `frame` was the last one. */
export async function checkEnd(
  { root, faults, patience, painter }: OpenGraphic,
  frame: number,
): Promise<void> {
  const looking = painter.hasStoppedAtLast();
  if (await patience.wait(looking, { during: "asking whether Chrome's drawing part has ended" })) {
    throw painter.stopped;
  }
  const during = "telling whether a script failed";
  const [fault] = await patience.wait(faults.all(), { during, late: () => tooLong(frame) });
  await stopFor(fault, root);
}

export const NO_ANSWER = "The graphic stopped answering. One of its scripts may never end.";

async function stopFor(fault: Fault | undefined, root: string): Promise<void> {
  if (fault) throw await faultOfPage(fault.problem, root, fault.during);
}

/** All that is known of a problem, for the graphic's own log. */
const inFull = ({ message, file, line }: GraphicProblem) =>
  `${message}${file ? ` (${file}${line ? `, line ${line}` : ""})` : ""}`;

const tooLong = (frame: number) =>
  `Frame ${frame} took too long to draw. One of the graphic's scripts may never end.`;

/**
 * Draws one frame and takes a picture of it, as a PNG with straight alpha. `fast` ones are larger.
 *
 * Nothing else may connect to a job's Chrome while it draws. Chrome drops a page's transparent
 * background when another client disconnects from it, or when a second session is detached from the
 * page. So the session of `ScriptFaults` stays attached until Chrome ends.
 */
export async function drawFrame(
  { page, root, faults, patience, painter }: OpenGraphic,
  frame: number,
  { fast }: { fast: boolean },
): Promise<Uint8Array> {
  patience.restart("draw");
  painter.frame = frame;
  faults.during = `Frame ${frame} could not be drawn.`;
  const late = () => tooLong(frame);
  const drawing = page.evaluate(
    (n) => (globalThis as unknown as GraphicPage).motionwright.show(n),
    frame,
  );
  const during = "drawing a frame";
  const problem = await patience.wait(drawing, { during, late, canGiveUp: true });
  if (problem) throw await faultOfPage(problem, root, faults.during);
  await stopFor(await patience.wait(faults.thrown(), { during, late }), root);
  const picture = page.screenshot({ omitBackground: true, optimizeForSpeed: fast });
  const waiting = { during: "taking a picture of a frame", late, isChromes: true };
  const taken = await patience.wait(picture, waiting);
  const looking = painter.hasStopped();
  if (await patience.wait(looking, { during: "asking whether Chrome's drawing part has ended" })) {
    throw painter.stopped;
  }
  return taken;
}

/** Answers a request with a file from `root`, and refuses all others. */
async function answer(root: string, request: HTTPRequest): Promise<void> {
  const url = request.url();
  // These are inside the page already.
  if (/^(data|blob):/.test(url)) return request.continue();
  if (!url.startsWith(ADDRESS)) return request.abort("blockedbyclient");
  const file = await fileInside(root, pathOf(url));
  const body = file ? await readFile(file).catch(() => null) : null;
  if (body === null) return request.respond({ status: 404 });
  return request.respond({
    status: 200,
    contentType: TYPES[extname(pathOf(url)).toLowerCase()] ?? "application/octet-stream",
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

import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { EngineContext, GraphicTarget } from "@motionwright/engine-api";
import puppeteer, { type HTTPRequest, type Page } from "puppeteer-core";
import { type Fault, ScriptFaults } from "./faults.ts";
import { type Job, throwIfCancelled } from "./job.ts";
import { Loading } from "./loading.ts";
import { ENTRY, fileInside } from "./page.ts";
import { ADDRESS, GraphicFault, type PageProblem, PlainError, pathOf } from "./problems.ts";

/** What page/start.js offers in every page. */
export interface GraphicPage {
  motionwright: {
    problems: PageProblem[];
    ready(limit: number): Promise<PageProblem | undefined>;
    length(): number;
    show(frame: number): Promise<PageProblem | undefined>;
    variables(): string | null;
    transition(): Promise<string | undefined>;
  };
}

/** How long a graphic may take to load, and then to get ready, in milliseconds. */
const LOAD_LIMIT = 15_000;
/** How long one frame may take. The page gives itself less, as its own answer says more. */
const FRAME_LIMIT = 20_000;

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
 */
export async function withGraphic<T>(
  ctx: EngineContext,
  job: Job,
  root: string,
  { size, scale = 1 }: Pick<GraphicTarget, "size" | "scale">,
  use: (page: Page, faults: ScriptFaults) => Promise<T>,
): Promise<T> {
  throwIfCancelled(job.signal);
  const loading = new Loading((text) => ctx.logGraphic(text));
  // Chrome is ended by the signal and never asked to close, since on Windows it can agree to and
  // then stay. Nothing is lost, as its profile is thrown away.
  const launching = puppeteer.launch({
    executablePath: ctx.chromePath,
    signal: job.signal,
    userDataDir: join(job.folder, "chrome"),
    // Nothing uses the first page, and a Chrome that ends during this wait is not noticed.
    waitForInitialPage: false,
    args: [...NO_NETWORK, ...SAME_EACH_TIME],
    logger: loading.logger,
  });
  const browser = await launching.catch((error) => {
    if (!job.signal.aborted) {
      ctx.log(`Chrome did not start: ${ctx.chromePath}`);
      ctx.logGraphic(String(error));
    }
    throw new PlainError("Chrome did not start, so the graphic could not be drawn.");
  });
  const ended = programEnd(browser.process() as ChildProcess);
  job.programs.push(ended);

  const work = async () => {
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
    const unanswered = new Set<HTTPRequest>();
    page.on("request", async (request) => {
      unanswered.add(request);
      // A page that is going away can no longer be answered, which is no trouble.
      await answer(root, request).catch(() => request.abort().catch(() => {}));
      unanswered.delete(request);
      loading.answer(request.url());
    });
    const late = () => {
      // It may well be why the page is stuck, and says more than that it is.
      const [fault] = faults.known;
      if (fault) return fault.problem;
      const [request] = unanswered;
      return request
        ? `The file "${pathOf(request.url())}" took too long to load.`
        : "The graphic did not finish loading. One of its scripts may never end.";
    };
    const inLoadTime = async <S>(step: Promise<S>, limit: number, during: string): Promise<S> => {
      let isLate = false;
      const why = () => {
        isLate = true;
        return late();
      };
      try {
        return await inTime(step, limit, why);
      } finally {
        if (isLate) {
          ctx.log(await loading.report(page, during, faults.known.length));
          loading.end();
        }
      }
    };
    await inLoadTime(page.goto(ADDRESS + ENTRY, { timeout: 0 }), LOAD_LIMIT, "opening its page");
    const problem = await inLoadTime(
      page.evaluate(
        (limit) => (globalThis as unknown as GraphicPage).motionwright.ready(limit),
        LOAD_LIMIT,
      ),
      // The page's own answer says more.
      LOAD_LIMIT + 1000,
      "getting ready to be drawn",
    );
    // Of a script that failed, Chrome knows more than the page does.
    const asking = () => inLoadTime(faults.all(), LOAD_LIMIT, "telling which script failed");
    const [fault] = problem?.kind === "script" ? await asking() : [];
    loading.end();
    if (problem) throw new GraphicFault(fault?.problem ?? problem);
    return use(page, faults);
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
  return Promise.race([work(), gone()]);
}

/** Fails if a script has failed already, even if the graphic can be drawn without it. */
export async function checkStart(faults: ScriptFaults): Promise<void> {
  const late = () => "The graphic stopped answering. One of its scripts may never end.";
  stopFor(await inTime(faults.thrown(), FRAME_LIMIT, late));
}

/** Fails if a script has failed that no `drawFrame` stopped for. `frame` was the last one drawn. */
export async function checkEnd(faults: ScriptFaults, frame: number): Promise<void> {
  const [fault] = await inTime(faults.all(), FRAME_LIMIT, () => tooLong(frame));
  stopFor(fault);
}

function stopFor(fault: Fault | undefined): void {
  if (!fault) return;
  const { problem, during } = fault;
  throw new GraphicFault({ ...problem, message: `${during} ${problem.message}` });
}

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
  ctx: EngineContext,
  page: Page,
  faults: ScriptFaults,
  frame: number,
  { fast }: { fast: boolean },
): Promise<Uint8Array> {
  const draw = async () => {
    faults.during = `Frame ${frame} could not be drawn.`;
    const problem = await page.evaluate(
      (n) => (globalThis as unknown as GraphicPage).motionwright.show(n),
      frame,
    );
    if (problem) {
      ctx.logGraphic(problem.message);
      throw new GraphicFault(problem);
    }
    stopFor(await faults.thrown());
    return page.screenshot({ omitBackground: true, optimizeForSpeed: fast });
  };
  return inTime(draw(), FRAME_LIMIT, () => tooLong(frame));
}

/** Gives up on a page that is stuck, as in a loop that never ends. */
export async function inTime<T>(
  step: Promise<T>,
  limit: number,
  why: () => string | PageProblem,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const said = why();
      reject(
        new GraphicFault(typeof said === "string" ? { kind: "graphic", message: said } : said),
      );
    }, limit);
  });
  return Promise.race([step, late]).finally(() => clearTimeout(timer));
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

// The smallest engine that passes the engine tests. A graphic is one HTML file that defines
// `window.graphic` (its length and settings) and `window.showFrame(n)`.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser, Page } from "puppeteer-core";
import { browserScript, launchChrome } from "../../src/conformance.js";
import {
  type Engine,
  type EngineContext,
  type EngineTemplate,
  type GraphicDescription,
  type GraphicTarget,
  RenderCancelled,
  type RenderFormat,
  type Values,
} from "../../src/index.js";

/** What a graphic's page defines. */
interface GraphicPage {
  graphic: Pick<GraphicDescription, "length" | "settings">;
  loaded?: Promise<void>;
  showFrame(frame: number): void;
}

const TEMPLATES: EngineTemplate[] = [
  { id: "blank", name: "Blank", seconds: 3 },
  { id: "title", name: "Title", seconds: 4 },
];

const sourceFile = (folder: string) => join(folder, "src", "index.html");

export const plainEngine: Engine = {
  manifest: {
    id: "plain",
    name: "Plain",
    version: "1.0.0",
    // It has no engine inside but itself.
    engineVersion: "1.0.0",
    apiVersion: 1,
    license: "Apache-2.0",
    templates: TEMPLATES,
  },

  async create(_ctx, { folder, length, template = "blank" }) {
    if (!TEMPLATES.some(({ id }) => id === template)) {
      throw new Error(`There is no template "${template}"`);
    }
    const page = await readFile(new URL(`./${template}.html`, import.meta.url), "utf8");
    await mkdir(join(folder, "src"), { recursive: true });
    await writeFile(sourceFile(folder), page.replace("length: 90", `length: ${length}`));
  },

  async describe(ctx, { folder }) {
    const size = { width: 640, height: 360 };
    return runJob(ctx, {}, (job) =>
      withPage(ctx, job, sourceFile(folder), { size }, async (page) => {
        const graphic = await page.evaluate(() => {
          const { graphic, showFrame } = globalThis as unknown as Partial<GraphicPage>;
          return showFrame && graphic;
        });
        if (graphic) return { ...graphic, problems: [] };
        const message = "The page does not define window.graphic and window.showFrame.";
        return {
          settings: [],
          problems: [{ severity: "error", message, file: "src/index.html" }],
        };
      }),
    );
  },

  async preparePreview(ctx, target) {
    const root = await buildPage(ctx.workDir, target);
    const page = await readFile(join(root, "index.html"), "utf8");
    const follow = `<script type="module">
      import { followHost, reportProblem } from "./follow-page.js";
      try {
        await window.loaded;
        followHost({ length: graphic.length, showFrame });
      } catch (error) {
        reportProblem(error);
      }
    </script>`;
    await writeFile(join(root, "index.html"), page + follow);
    await writeFile(join(root, "follow-page.js"), await browserScript("follow-page"));
    return { root, entry: "index.html" };
  },

  async render(ctx, request, { signal, progress }) {
    const { from, to, format, output, frameRate } = request;
    return runJob(ctx, { signal, output }, async (job) => {
      if (format === "png-sequence") await mkdir(output, { recursive: true });
      const encoder = startFfmpeg(ctx, job, [
        ...["-y", "-f", "image2pipe", "-c:v", "png"],
        ...["-framerate", `${frameRate.num}/${frameRate.den}`, "-i", "pipe:0"],
        ...ENCODING[format],
        format === "png-sequence" ? join(output, "frame-%06d.png") : output,
      ]);
      let done = 0;
      await drawFrames(ctx, job, request, from, to, async (picture) => {
        await encoder.write(picture);
        progress(++done, to - from);
      });
      await encoder.finish();
      return { frames: to - from };
    });
  },

  async still(ctx, request, { signal }) {
    const { frame, output } = request;
    await runJob(ctx, { signal, output }, async (job) => {
      let picture: Uint8Array = new Uint8Array();
      await drawFrames(ctx, job, request, frame, frame + 1, async (drawn) => {
        picture = drawn;
      });
      // Written once Chrome is done with. While Chrome is in use, its end drops the work at once,
      // and a write dropped half-way could still put the file there after it has been deleted.
      throwIfCancelled(job.signal);
      await writeFile(output, picture);
    });
  },

  async guide() {
    return "Write one HTML file that defines `window.graphic` and `window.showFrame(frame)`.";
  },
};

const ENCODING: Record<RenderFormat, string[]> = {
  prores4444: ["-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le"],
  // Alternate reference frames cannot be used with transparency.
  "webm-alpha": [
    ...["-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0"],
    ...["-deadline", "realtime", "-cpu-used", "6", "-crf", "20", "-b:v", "0"],
  ],
  "png-sequence": ["-c:v", "png", "-start_number", "0"],
};

/** Starts FFmpeg reading from its standard input. It is stopped with the job. */
function startFfmpeg(ctx: EngineContext, job: Job, args: string[]) {
  throwIfCancelled(job.signal);
  const ffmpeg = spawn(ctx.ffmpegPath, ["-v", "error", ...args], {
    stdio: ["pipe", "ignore", "pipe"],
    windowsHide: true,
  });
  let complaint = "";
  ffmpeg.stderr.on("data", (text) => {
    complaint += text;
  });
  // If FFmpeg goes away while it is being written to, `ended` says why.
  ffmpeg.stdin.on("error", () => {});

  /** Why FFmpeg failed, or nothing if it did not. Never rejects, so it can be left for later. */
  const ended = new Promise<Error | undefined>((done) => {
    const failed = (why: string) => new Error(`FFmpeg failed (${ctx.ffmpegPath}): ${why}`);
    ffmpeg.on("error", (error) => done(failed(error.message)));
    ffmpeg.on("close", (code) =>
      done(code === 0 ? undefined : failed(complaint || `it ended with ${code}`)),
    );
  });

  job.programs.push(ended);
  // FFmpeg does not heed a polite request while it waits for its next picture.
  job.signal.addEventListener("abort", () => ffmpeg.kill("SIGKILL"));

  return {
    async write(picture: Uint8Array) {
      const written = new Promise<undefined>((done) => {
        ffmpeg.stdin.write(picture, () => done(undefined));
      });
      const failure = await Promise.race([ended, written]);
      if (failure) throw failure;
    },
    async finish() {
      ffmpeg.stdin.end();
      const failure = await ended;
      if (failure) throw failure;
    },
  };
}

/** A piece of work that uses other programs. */
export interface Job {
  /** For its temporary files, Chrome's profile among them. Deleted when the job ends. */
  folder: string;
  /** Aborted on a cancel, and when the work is over. Ends the job's programs. */
  signal: AbortSignal;
  /** Settles as each program ends. */
  programs: Promise<unknown>[];
}

/**
 * How long a job waits for things to stop, in milliseconds from the cancel. One clock serves them
 * all, so that a slow stop at each step cannot add up to the 5 seconds an engine has.
 */
const LIMITS = { programs: 2000, folder: 2500, output: 3000 };

/**
 * Does some work, then ends its programs and deletes its folder, and its output if it did not
 * finish. Whatever has not stopped or been deleted in time is logged and left.
 */
async function runJob<T>(
  ctx: EngineContext,
  { signal, output }: { signal?: AbortSignal; output?: string },
  work: (job: Job) => Promise<T>,
): Promise<T> {
  if (signal) throwIfCancelled(signal);
  const folder = await mkdtemp(join(ctx.workDir, "job-"));
  const stop = new AbortController();
  const programs: Promise<unknown>[] = [];
  let stoppedAt = 0;
  const stopAll = () => {
    if (stop.signal.aborted) return;
    stoppedAt = performance.now();
    stop.abort();
  };
  const timeLeft = (limit: number) => stoppedAt + limit - performance.now();

  let workEnded = false;
  /** Whether all that was told to stop has done so, as far as is known. */
  let stopped = true;
  /** Ends the wait for work that carries on after it has been stopped. */
  const stuck = new Promise<never>((_, reject) => {
    stop.signal.addEventListener("abort", async () => {
      await wait(LIMITS.programs);
      if (!workEnded) {
        stopped = false;
        // Said here because a Chrome that is still starting is not among `programs` yet.
        ctx.log("The work had not stopped in time, so a program or a file may be left behind");
      }
      reject(new Error("The work did not stop when it was told to"));
    });
  });
  const clearUp = async () => {
    stopAll();
    const inTime = await Promise.race([
      Promise.all(programs).then(() => true),
      wait(timeLeft(LIMITS.programs)).then(() => false),
    ]);
    stopped &&= inTime;
    const took = Math.round(performance.now() - stoppedAt);
    ctx.log(`Programs ${inTime ? "ended" : "had not ended"} ${took} ms after being stopped`);
    await remove(ctx, folder, timeLeft(LIMITS.folder));
  };

  signal?.addEventListener("abort", stopAll);
  if (signal?.aborted) stopAll();
  try {
    const job = { folder, signal: stop.signal, programs };
    const working = work(job).finally(() => {
      workEnded = true;
    });
    const result = await Promise.race([working, stuck]).finally(clearUp);
    if (signal) throwIfCancelled(signal);
    return result;
  } catch (error) {
    if (output && !(await remove(ctx, output, timeLeft(LIMITS.output)))) stopped = false;
    // Being stopped makes Chrome and FFmpeg fail, but that is not why the work ended.
    if (signal?.aborted) throw new RenderCancelled({ stopped });
    throw error;
  } finally {
    signal?.removeEventListener("abort", stopAll);
  }
}

/**
 * Deletes a file or folder. Windows can hold on to a file for a moment after the program using it
 * has ended. One that stays busy is left, so as not to hide how the work ended or hold it up.
 */
async function remove(ctx: EngineContext, path: string, milliseconds: number): Promise<boolean> {
  const deadline = performance.now() + milliseconds;
  let problem: unknown = "it took too long";
  const tryUntilDeleted = async () => {
    for (;;) {
      try {
        await rm(path, { recursive: true, force: true });
        return true;
      } catch (error) {
        problem = error;
        if (performance.now() > deadline) return false;
        await wait(50);
      }
    }
  };
  const deleted = await Promise.race([tryUntilDeleted(), wait(milliseconds).then(() => false)]);
  if (!deleted) ctx.log(`Could not delete ${path}: ${problem}`);
  return deleted;
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new RenderCancelled();
}

/** Copies the graphic and the pictures it uses into a new folder in `parent` that needs nothing else. */
async function buildPage(parent: string, target: GraphicTarget): Promise<string> {
  const root = await mkdtemp(join(parent, "page-"));
  const values: Values = { ...target.values };
  if (typeof values.logo === "string" && values.logo !== "") {
    const base = values.logo.startsWith("media/") ? target.projectFolder : target.folder;
    const copy = `logo${extname(values.logo)}`;
    await copyFile(join(base, values.logo), join(root, copy));
    values.logo = copy;
  }
  const source = await readFile(sourceFile(target.folder), "utf8");
  // "<" is escaped so that no value can end the script early.
  const json = JSON.stringify(values).replaceAll("<", "\\u003c");
  const page = source.replace(
    "<head>",
    () => `<head><script>window.graphicValues = ${json};</script>`,
  );
  await writeFile(join(root, "index.html"), page);
  return root;
}

/** Where a job opens its pages. `ended` settles once that is gone, which is soon after the job. */
export interface JobBrowser {
  browser: Pick<Browser, "newPage">;
  ended: Promise<unknown>;
}

/** The context, with something to open pages in when each job is not to start its own Chrome. */
export interface PlainContext extends EngineContext {
  openBrowser?(job: Job): Promise<JobBrowser>;
}

/** Starts a Chrome of the job's own. */
async function startChrome(ctx: EngineContext, job: Job): Promise<JobBrowser> {
  // Chrome is ended by the signal and never asked to close, since on Windows it can agree to and
  // then stay. Nothing is lost, as its profile is thrown away.
  const browser = await launchChrome(ctx.chromePath, {
    signal: job.signal,
    profile: join(job.folder, "chrome"),
  });
  return { browser, ended: programEnd(browser.process() as ChildProcess) };
}

/** Opens a page in a browser that is ended with the job: a Chrome of its own, unless `ctx` has one. */
async function withPage<T>(
  ctx: PlainContext,
  job: Job,
  file: string,
  { size, scale = 1 }: Pick<GraphicTarget, "size" | "scale">,
  use: (page: Page) => Promise<T>,
): Promise<T> {
  throwIfCancelled(job.signal);
  const { browser, ended } = await (ctx.openBrowser?.(job) ?? startChrome(ctx, job));
  job.programs.push(ended);
  const work = async () => {
    const page = await browser.newPage();
    await page.setViewport({ ...size, deviceScaleFactor: scale });
    page.on("pageerror", (error) => ctx.logGraphic(`${basename(file)}: ${error}`));
    // The disk may be busy with other work, which is no fault of the graphic's.
    await page.goto(pathToFileURL(file).href, { timeout: 90_000 });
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

function wait(milliseconds: number): Promise<void> {
  return new Promise((done) => setTimeout(done, milliseconds));
}

async function programEnd(program: ChildProcess): Promise<void> {
  if (program.exitCode === null && program.signalCode === null) await once(program, "exit");
}

async function drawFrames(
  ctx: EngineContext,
  job: Job,
  target: GraphicTarget,
  from: number,
  to: number,
  take: (picture: Uint8Array) => Promise<void>,
): Promise<void> {
  const root = await buildPage(job.folder, target);
  await withPage(ctx, job, join(root, "index.html"), target, async (page) => {
    await page.evaluate(() => (globalThis as unknown as GraphicPage).loaded);
    for (let frame = from; frame < to; frame++) {
      throwIfCancelled(job.signal);
      await page.evaluate((n) => (globalThis as unknown as GraphicPage).showFrame(n), frame);
      await take(await page.screenshot({ omitBackground: true }));
    }
  });
}

// The smallest engine that passes the engine tests. A graphic is one HTML file that defines
// `window.graphic` (its length and settings) and `window.showFrame(n)`.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "puppeteer-core";
import { browserScript, launchChrome } from "../../src/conformance.js";
import {
  type Engine,
  type EngineContext,
  type GraphicDescription,
  type GraphicTarget,
  RenderCancelled,
  type RenderFormat,
  type Size,
  type Values,
} from "../../src/index.js";

/** What a graphic's page defines. */
interface GraphicPage {
  graphic: Pick<GraphicDescription, "length" | "settings">;
  loaded?: Promise<void>;
  showFrame(frame: number): void;
}

const TEMPLATES = ["blank", "title"];

const sourceFile = (folder: string) => join(folder, "src", "index.html");

export const plainEngine: Engine = {
  manifest: { id: "plain", name: "Plain", version: "1.0.0", apiVersion: 1, license: "Apache-2.0" },

  async create(_ctx, { folder, length, template = "blank" }) {
    if (!TEMPLATES.includes(template)) throw new Error(`There is no template "${template}"`);
    const page = await readFile(new URL(`./${template}.html`, import.meta.url), "utf8");
    await mkdir(join(folder, "src"), { recursive: true });
    await writeFile(sourceFile(folder), page.replace("length: 90", `length: ${length}`));
  },

  async describe(ctx, { folder }) {
    const profile = await mkdtemp(join(ctx.workDir, "chrome-"));
    const options = { size: { width: 640, height: 360 }, profile };
    try {
      return await withPage(ctx, sourceFile(folder), options, async (page) => {
        const graphic = await page.evaluate(() => {
          const { graphic, showFrame } = globalThis as unknown as Partial<GraphicPage>;
          return showFrame && graphic;
        });
        if (graphic) return { ...graphic, problems: [] };
        const message = "The page does not define window.graphic and window.showFrame.";
        return {
          length: 0,
          settings: [],
          problems: [{ severity: "error", message, file: "src/index.html" }],
        };
      });
    } finally {
      await remove(ctx, profile);
    }
  },

  async preparePreview(ctx, target) {
    const root = await buildPage(ctx, target);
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
    throwIfCancelled(signal);
    if (format === "png-sequence") await mkdir(output, { recursive: true });
    const encoder = startFfmpeg(ctx, [
      ...["-y", "-f", "image2pipe", "-c:v", "png"],
      ...["-framerate", `${frameRate.num}/${frameRate.den}`, "-i", "pipe:0"],
      ...ENCODING[format],
      format === "png-sequence" ? join(output, "frame-%06d.png") : output,
    ]);
    signal.addEventListener("abort", encoder.stop);
    try {
      let done = 0;
      await drawFrames(ctx, request, from, to, signal, async (picture) => {
        await encoder.write(picture);
        progress(++done, to - from);
      });
      await encoder.finish();
      throwIfCancelled(signal);
    } catch (error) {
      encoder.stop();
      await encoder.ended;
      await remove(ctx, output);
      // Being stopped makes Chrome and FFmpeg fail, but that is not why the render ended.
      throwIfCancelled(signal);
      throw error;
    } finally {
      signal.removeEventListener("abort", encoder.stop);
    }
    return { frames: to - from };
  },

  async still(ctx, request, { signal }) {
    const { frame, output } = request;
    throwIfCancelled(signal);
    try {
      await drawFrames(ctx, request, frame, frame + 1, signal, (picture) =>
        writeFile(output, picture),
      );
      throwIfCancelled(signal);
    } catch (error) {
      await remove(ctx, output);
      // Being stopped makes Chrome fail, but that is not why the still ended.
      throwIfCancelled(signal);
      throw error;
    }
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

/** Starts FFmpeg reading from its standard input. */
function startFfmpeg(ctx: EngineContext, args: string[]) {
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

  return {
    ended,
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
    // FFmpeg does not heed a polite request while it waits for its next picture.
    stop: () => void ffmpeg.kill("SIGKILL"),
  };
}

/**
 * Deletes a file or folder. Windows can hold on to a file for a moment after the program using it
 * has ended. One that stays busy is left, so as not to hide how the work ended or hold it up.
 */
async function remove(ctx: EngineContext, path: string): Promise<void> {
  const deadline = performance.now() + 1500;
  for (;;) {
    try {
      await rm(path, { recursive: true, force: true });
      return;
    } catch (error) {
      if (performance.now() > deadline) {
        ctx.log(`Could not delete ${path}: ${error}`);
        return;
      }
      await wait(50);
    }
  }
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new RenderCancelled();
}

/** Copies the graphic and the pictures it uses into a new folder that needs nothing else. */
async function buildPage(ctx: EngineContext, target: GraphicTarget): Promise<string> {
  const root = await mkdtemp(join(ctx.workDir, "page-"));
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

async function withPage<T>(
  ctx: EngineContext,
  file: string,
  { size, profile, signal }: { size: Size; profile: string; signal?: AbortSignal },
  use: (page: Page) => Promise<T>,
): Promise<T> {
  const stop = new AbortController();
  const browser = await launchChrome(ctx.chromePath, {
    signal: AbortSignal.any(signal ? [signal, stop.signal] : [stop.signal]),
    profile,
  });
  const ended = programEnd(browser.process() as ChildProcess);
  const work = async () => {
    const page = await browser.newPage();
    await page.setViewport(size);
    page.on("pageerror", (error) => ctx.log(`${basename(file)}: ${error}`));
    await page.goto(pathToFileURL(file).href);
    return use(page);
  };
  const gone = async () => {
    await ended;
    throw new Error("Chrome ended before the work was done");
  };
  try {
    // Puppeteer does not always notice that Chrome has ended: opening a page then takes it 30
    // seconds to give up.
    return await Promise.race([work(), gone()]);
  } finally {
    // Chrome is ended and not asked to close, since on Windows it can agree to and then stay.
    // Nothing is lost, as its profile is thrown away.
    const asked = performance.now();
    stop.abort();
    const inTime = await Promise.race([ended.then(() => true), wait(2000).then(() => false)]);
    const took = Math.round(performance.now() - asked);
    ctx.log(`Chrome ${inTime ? "ended" : "had not ended"} ${took} ms after being stopped`);
  }
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((done) => setTimeout(done, milliseconds));
}

async function programEnd(program: ChildProcess): Promise<void> {
  if (program.exitCode === null && program.signalCode === null) await once(program, "exit");
}

async function drawFrames(
  ctx: EngineContext,
  target: GraphicTarget,
  from: number,
  to: number,
  signal: AbortSignal,
  take: (picture: Uint8Array) => Promise<void>,
): Promise<void> {
  throwIfCancelled(signal);
  const root = await buildPage(ctx, target);
  try {
    const options = { size: target.size, profile: join(root, "chrome"), signal };
    await withPage(ctx, join(root, "index.html"), options, async (page) => {
      await page.evaluate(() => (globalThis as unknown as GraphicPage).loaded);
      for (let frame = from; frame < to; frame++) {
        throwIfCancelled(signal);
        await page.evaluate((n) => (globalThis as unknown as GraphicPage).showFrame(n), frame);
        await take(await page.screenshot({ omitBackground: true }));
      }
    });
  } finally {
    await remove(ctx, root);
  }
}

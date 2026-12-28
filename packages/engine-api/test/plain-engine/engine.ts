// The smallest engine that passes the engine tests. A graphic is one HTML file that defines
// `window.graphic` (its length and settings) and `window.showFrame(n)`.
import { spawn } from "node:child_process";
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

const sourceFile = (folder: string) => join(folder, "src", "index.html");

export const plainEngine: Engine = {
  manifest: { id: "plain", name: "Plain", version: "1.0.0", apiVersion: 1, license: "Apache-2.0" },

  async create(_ctx, { folder, length }) {
    const template = await readFile(new URL("./graphic.html", import.meta.url), "utf8");
    await mkdir(join(folder, "src"), { recursive: true });
    await writeFile(sourceFile(folder), template.replace("length: 90", `length: ${length}`));
  },

  async describe(ctx, { folder }) {
    return withPage(ctx, sourceFile(folder), { width: 640, height: 360 }, async (page) => {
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
  },

  async preparePreview(ctx, target) {
    const root = await buildPage(ctx, target);
    const page = await readFile(join(root, "index.html"), "utf8");
    const follow = `<script type="module">
      import { followHost } from "./follow-page.js";
      await window.loaded;
      followHost({ length: graphic.length, showFrame });
    </script>`;
    await writeFile(join(root, "index.html"), page + follow);
    await writeFile(join(root, "follow-page.js"), await browserScript("follow-page"));
    return { root, entry: "index.html" };
  },

  async render(ctx, request, { signal, progress }) {
    const { from, to, format, output, frameRate } = request;
    throwIfCancelled(signal);
    if (format === "png-sequence") await mkdir(output, { recursive: true });
    const ffmpeg = spawn(
      ctx.ffmpegPath,
      [
        ...["-v", "error", "-y", "-f", "image2pipe", "-c:v", "png"],
        ...["-framerate", `${frameRate.num}/${frameRate.den}`, "-i", "pipe:0"],
        ...ENCODING[format],
        format === "png-sequence" ? join(output, "frame-%06d.png") : output,
      ],
      { stdio: ["pipe", "ignore", "pipe"], windowsHide: true },
    );
    const ended = once(ffmpeg, "close");
    let complaint = "";
    ffmpeg.stderr.on("data", (text) => {
      complaint += text;
    });
    // If FFmpeg stops early, its exit code says so.
    ffmpeg.stdin.on("error", () => {});
    try {
      let done = 0;
      await drawFrames(ctx, request, from, to, signal, async (picture) => {
        if (!ffmpeg.stdin.write(picture)) {
          await Promise.race([once(ffmpeg.stdin, "drain"), ended]);
        }
        progress(++done, to - from);
      });
      ffmpeg.stdin.end();
      const [code] = await ended;
      if (code !== 0) throw new Error(`FFmpeg could not write ${output}: ${complaint}`);
    } catch (error) {
      // FFmpeg does not heed a polite request while it waits for its next picture.
      ffmpeg.kill("SIGKILL");
      await ended;
      await rm(output, { recursive: true, force: true });
      throw error;
    }
    return { frames: to - from };
  },

  async still(ctx, request, { signal }) {
    const { frame, output } = request;
    await drawFrames(ctx, request, frame, frame + 1, signal, (picture) =>
      writeFile(output, picture),
    );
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
  size: Size,
  use: (page: Page) => Promise<T>,
): Promise<T> {
  const browser = await launchChrome(ctx.chromePath);
  try {
    const page = await browser.newPage();
    await page.setViewport(size);
    page.on("pageerror", (error) => ctx.log(`${basename(file)}: ${error}`));
    await page.goto(pathToFileURL(file).href);
    return await use(page);
  } finally {
    await browser.close();
  }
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
    await withPage(ctx, join(root, "index.html"), target.size, async (page) => {
      await page.evaluate(() => (globalThis as unknown as GraphicPage).loaded);
      for (let frame = from; frame < to; frame++) {
        throwIfCancelled(signal);
        await page.evaluate((n) => (globalThis as unknown as GraphicPage).showFrame(n), frame);
        await take(await page.screenshot({ omitBackground: true }));
      }
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

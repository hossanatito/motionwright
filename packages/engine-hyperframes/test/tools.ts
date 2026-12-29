import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { EngineContext, GraphicTarget } from "@motionwright/engine-api";
import { testContext } from "@motionwright/engine-api/conformance";
import { beforeEach } from "vitest";
import { hyperframes } from "../src/index.ts";

export const FRAME_RATE = { num: 30, den: 1 };
/** The graphic that most tests work on. The app never lists it. */
export const TEST_TEMPLATE = { template: "engine-test", length: 90, frameRate: FRAME_RATE };
export const neverCancelled = () => ({ signal: new AbortController().signal, progress() {} });

/** What the plugin has logged during the test that runs. A test that fails prints it. */
const loggedNow: string[] = [];
beforeEach(({ task, onTestFailed }) => {
  loggedNow.length = 0;
  onTestFailed(() => {
    if (loggedNow.length > 0) console.log(`Logged in "${task.name}":\n${loggedNow.join("\n")}`);
  });
});

/** The same context, with whatever it logs also kept for a test that fails. */
export function withLog(ctx: EngineContext): EngineContext {
  const keep = (write: (text: string) => void) => (text: string) => {
    loggedNow.push(`${new Date().toISOString().slice(11, 23)}  ${text}`);
    write(text);
  };
  return { ...ctx, log: keep(ctx.log), logGraphic: keep(ctx.logGraphic) };
}

/** A temporary folder with a graphic made from the test template, and all a test needs to draw it. */
export async function newProject() {
  const root = await mkdtemp(join(tmpdir(), "mw-hyperframes-"));
  const workDir = join(root, "work");
  await mkdir(workDir);
  const logged: string[] = [];
  const graphicLogged: string[] = [];
  const ctx = withLog({
    ...testContext(),
    workDir,
    log: (text) => void logged.push(text),
    logGraphic: (text) => void graphicLogged.push(text),
  });
  const folder = join(root, "graphics", "title");
  await hyperframes.create(ctx, { folder, ...TEST_TEMPLATE });
  const target: GraphicTarget = {
    folder,
    projectFolder: root,
    values: {},
    size: { width: 640, height: 360 },
    frameRate: FRAME_RATE,
  };
  return {
    root,
    ctx,
    /** What the plugin said in its own words, and what it passed on from pages and tools. */
    logged,
    graphicLogged,
    target,
    /** Makes a graphic from the test template with some of its source changed. */
    async changedGraphic(name: string, change: (source: string) => string): Promise<string> {
      const changed = join(root, "graphics", name);
      await hyperframes.create(ctx, { folder: changed, ...TEST_TEMPLATE });
      const file = join(changed, "src", "index.html");
      await writeFile(file, change(await readFile(file, "utf8")));
      return changed;
    },
    // Windows can hold on to a file for a moment after the program using it has ended.
    remove: () => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  };
}

export async function run(program: string, args: string[]): Promise<Buffer> {
  const options = { encoding: "buffer", maxBuffer: 2 ** 28, windowsHide: true } as const;
  return (await promisify(execFile)(program, args, options)).stdout;
}

/** The first frame of a picture or a video, read as BT.709, as red, green, blue and opacity. */
export async function readPixels(ctx: EngineContext, file: string, width: number) {
  // FFmpeg's own VP9 decoder drops transparency.
  const decoder = file.endsWith(".webm") ? ["-c:v", "libvpx-vp9"] : [];
  const pixels = await run(ctx.ffmpegPath, [
    ...["-v", "error", ...decoder, "-i", file, "-frames:v", "1"],
    ...(file.endsWith(".png") ? [] : ["-vf", "scale=in_color_matrix=bt709:in_range=tv"]),
    ...["-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"],
  ]);
  return {
    height: pixels.length / 4 / width,
    at: (x: number, y: number) => [
      ...pixels.subarray((y * width + x) * 4, (y * width + x + 1) * 4),
    ],
  };
}

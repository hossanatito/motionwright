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
    data: pixels,
    height: pixels.length / 4 / width,
    at: (x: number, y: number) => [
      ...pixels.subarray((y * width + x) * 4, (y * width + x + 1) * 4),
    ],
  };
}

export interface Difference {
  /** How many pixels are not the same. */
  count: number;
  /** The largest difference in opacity or in a colour, from 0 to 255. */
  most: number;
  /** Both in words, and where the pixels are. */
  text: string;
}
export const SAME: Difference = { count: 0, most: 0, text: "no pixel differs" };

/** How two pictures of the same width differ. Both are red, green, blue and opacity, a byte each. */
export function differenceOf(one: Buffer, other: Buffer, width: number): Difference {
  if (one.equals(other)) return SAME;
  if (one.length !== other.length) {
    const [a, b] = [one, other].map(({ length }) => length / 4 / width);
    return { count: Number.NaN, most: 255, text: `${a} and ${b} pixels high` };
  }
  const box = { left: width, top: Number.POSITIVE_INFINITY, right: 0, bottom: 0 };
  /** How many pixels differ by how much. */
  const levels = new Map<number, number>();
  let worst = { apart: 0, text: "" };
  for (let at = 0; at < one.length; at += 4) {
    if (one.readUInt32LE(at) === other.readUInt32LE(at)) continue;
    const [a, b] = [[...one.subarray(at, at + 4)], [...other.subarray(at, at + 4)]];
    const seen = asSeen(b);
    const apart = Math.max(...asSeen(a).map((value, part) => Math.abs(value - (seen[part] ?? 0))));
    levels.set(apart, (levels.get(apart) ?? 0) + 1);
    const [x, y] = [(at / 4) % width, Math.floor(at / 4 / width)];
    box.left = Math.min(box.left, x);
    box.right = Math.max(box.right, x);
    box.top = Math.min(box.top, y);
    box.bottom = Math.max(box.bottom, y);
    if (apart > worst.apart) {
      worst = { apart, text: ` The most is at ${x}, ${y}: ${a} and ${b}` };
    }
  }
  const count = [...levels.values()].reduce((sum, pixels) => sum + pixels, 0);
  const each = [...levels]
    .sort(([a], [b]) => b - a)
    .slice(0, 5)
    .map(([apart, pixels]) => `${pixels} by ${apart}`);
  const text =
    `${count} of ${one.length / 4} pixels differ, ${each.join(", ")}, between ` +
    `${box.left}, ${box.top} and ${box.right}, ${box.bottom}.${worst.text}`;
  return { count, most: worst.apart, text };
}

/** Red, green and blue weighted by opacity, as the colour of an invisible pixel means nothing. */
function asSeen([red = 0, green = 0, blue = 0, opacity = 0]: number[]): number[] {
  const seen = [red, green, blue].map((colour) => Math.round((colour * opacity) / 255));
  return [...seen, opacity];
}

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Setting, Size } from "@motionwright/engine-api";
import { launchChrome, testContext } from "@motionwright/engine-api/conformance";
import type { Page } from "puppeteer-core";
import type { GraphicPage } from "../src/browser.ts";
import { fileInside } from "../src/files.ts";
import { hyperframes } from "../src/index.ts";
import { buildPage } from "../src/page.ts";
import { FRAME_RATE, readPixels, withLog } from "./tools.ts";

// Draws the starter graphics in one Chrome that stays open, and measures what is on the page.

export const STARTERS = [
  { id: "opening-title", name: "Opening title", seconds: 4 },
  { id: "name-label", name: "Name label", seconds: 4 },
  { id: "call-out", name: "Call-out", seconds: 3 },
  { id: "end-card", name: "End card", seconds: 4 },
] as const;
export type StarterId = (typeof STARTERS)[number]["id"];

export const SHAPES = {
  wide: { width: 1920, height: 1080 },
  tall: { width: 1080, height: 1920 },
  square: { width: 1080, height: 1080 },
} satisfies Record<string, Size>;
export type Shape = keyof typeof SHAPES;

export type Values = Record<string, string>;

const TYPES: Record<string, string> = {
  ".css": "text/css",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

/** How many pages are drawn at once. The computer may be busy with other work. */
const PAGES = 3;

export async function openStage() {
  const root = await mkdtemp(join(tmpdir(), "mw-starters-"));
  const workDir = join(root, "work");
  await mkdir(workDir);
  const ctx = withLog({
    ...testContext(),
    fontsDir: fileURLToPath(new URL("../fonts/", import.meta.url)),
    workDir,
  });
  const folderOf = (id: StarterId) => join(root, "graphics", id);
  const settings = {} as Record<StarterId, Setting[]>;
  const descriptions = await Promise.all(
    STARTERS.map(async ({ id, seconds }) => {
      const length = seconds * 30;
      const [folder, frameRate] = [folderOf(id), FRAME_RATE];
      await hyperframes.create(ctx, { folder, length, frameRate, template: id });
      const description = await hyperframes.describe(ctx, { folder, frameRate });
      settings[id] = description.settings;
      return [id, description] as const;
    }),
  );

  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://local");
    const file = await fileInside(workDir, decodeURIComponent(pathname.slice(1)));
    const type = { "content-type": TYPES[extname(pathname)] ?? "application/octet-stream" };
    response.writeHead(file ? 200 : 404, type).end(file && (await readFile(file)));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const browser = await launchChrome(ctx.chromePath, {
    // As src/browser.ts has them.
    args: ["--disable-lcd-text", "--font-render-hinting=none", "--disable-checker-imaging"],
  });

  // Each in a window of its own, as Chrome does not draw a tab that is behind another.
  const windows = Array.from({ length: PAGES }, () => browser.newPage({ type: "window" }));
  const idle = await Promise.all(windows);
  const waiting: ((page: Page) => void)[] = [];
  let pages = 0;

  /** Opens a graphic with some values, uses its page, and puts it away. */
  async function withStarter<T>(
    { id, shape, values = {}, scale = 1 }: Drawing,
    use: (page: StarterPage) => Promise<T>,
  ): Promise<T> {
    const page = idle.pop() ?? (await new Promise<Page>((done) => waiting.push(done)));
    const name = `drawn-${pages++}`;
    try {
      const size = SHAPES[shape];
      const target = { folder: folderOf(id), projectFolder: root, values, size };
      await buildPage(ctx, join(workDir, name), { ...target, frameRate: FRAME_RATE });
      await page.setViewport({ ...size, deviceScaleFactor: scale });
      await page.goto(`http://127.0.0.1:${port}/${name}/index.html`);
      const problem = await page.evaluate(() =>
        (globalThis as unknown as GraphicPage).motionwright.ready(),
      );
      if (problem) throw new Error(`${id} did not get ready: ${problem.message}`);
      return await use({
        page,
        async show(frame) {
          const fault = await page.evaluate(
            (n) => (globalThis as unknown as GraphicPage).motionwright.show(n),
            frame,
          );
          if (fault) throw new Error(fault.message);
        },
        measure: (...frames) => page.evaluate(measure, frames),
        picture: () => page.screenshot({ omitBackground: true, optimizeForSpeed: true }),
      });
    } finally {
      await rm(join(workDir, name), { recursive: true, force: true });
      const next = waiting.shift();
      if (next) next(page);
      else idle.push(page);
    }
  }

  let compared = 0;
  /** How two pictures of the same size, as PNGs, differ. */
  async function compare(one: Uint8Array, other: Uint8Array): Promise<Difference> {
    if (Buffer.from(one).equals(other)) return { count: 0, most: 0, text: "no pixel differs" };
    const files = await Promise.all(
      [one, other].map(async (picture) => {
        const file = join(root, `compared-${compared++}.png`);
        await writeFile(file, picture);
        return file;
      }),
    );
    const width = Buffer.from(one).readUInt32BE(16);
    const [a, b] = await Promise.all(files.map((file) => readPixels(ctx, file, width)));
    await Promise.all(files.map((file) => rm(file)));
    return differenceOf(a as Pixels, b as Pixels, width);
  }

  return {
    root,
    ctx,
    browser,
    compare,
    folderOf,
    descriptions: Object.fromEntries(descriptions),
    settings,
    withStarter,
    async close() {
      await browser.close();
      await new Promise((done) => {
        server.close(done);
        server.closeAllConnections();
      });
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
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
type Pixels = Awaited<ReturnType<typeof readPixels>>;

function differenceOf(one: Pixels, other: Pixels, width: number): Difference {
  if (one.height !== other.height) {
    return { count: Number.NaN, most: 255, text: `${one.height} and ${other.height} pixels high` };
  }
  const box = { left: width, top: one.height, right: 0, bottom: 0 };
  /** How many pixels differ by how much. */
  const levels = new Map<number, number>();
  let worst = { apart: 0, text: "" };
  for (let y = 0; y < one.height; y++) {
    for (let x = 0; x < width; x++) {
      const [a, b] = [one.at(x, y), other.at(x, y)];
      if (a.every((value, at) => value === b[at])) continue;
      const apart = Math.max(
        ...asSeen(a).map((value, at) => Math.abs(value - (asSeen(b)[at] ?? 0))),
      );
      levels.set(apart, (levels.get(apart) ?? 0) + 1);
      box.left = Math.min(box.left, x);
      box.right = Math.max(box.right, x);
      box.top = Math.min(box.top, y);
      box.bottom = Math.max(box.bottom, y);
      if (apart > worst.apart) {
        worst = { apart, text: ` The most is at ${x}, ${y}: ${a} and ${b}` };
      }
    }
  }
  const count = [...levels.values()].reduce((sum, pixels) => sum + pixels, 0);
  const each = [...levels]
    .sort(([a], [b]) => b - a)
    .slice(0, 5)
    .map(([apart, pixels]) => `${pixels} by ${apart}`);
  const text =
    `${count} of ${width * one.height} pixels differ, ${each.join(", ")}, between ` +
    `${box.left}, ${box.top} and ${box.right}, ${box.bottom}.${worst.text}`;
  return { count, most: worst.apart, text };
}

/** Red, green and blue weighted by opacity, as the colour of an invisible pixel means nothing. */
function asSeen([red = 0, green = 0, blue = 0, opacity = 0]: number[]): number[] {
  const seen = [red, green, blue].map((colour) => Math.round((colour * opacity) / 255));
  return [...seen, opacity];
}

export type Stage = Awaited<ReturnType<typeof openStage>>;

export interface Drawing {
  id: StarterId;
  shape: Shape;
  values?: Values;
  scale?: 1 | 2;
}

export interface StarterPage {
  page: Page;
  show(frame: number): Promise<void>;
  /** Draws some frames in turn, and gives each layout that differs from the one before it. */
  measure(...frames: number[]): Promise<{ frame: number; layout: Layout }[]>;
  /** What is on the page now, as a PNG with a transparent background. */
  picture(): Promise<Uint8Array>;
}

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Layout {
  picture: Box;
  texts: {
    setting: string;
    words: string;
    fontSize: number;
    /** Where each run of letters is, ink and all. A line has more than one if it is mixed. */
    runs: Box[];
    /** How many lines it takes. */
    lines: number;
    /** Letters whose ink touches that of a letter on the next line. */
    collisions: string[];
    /** Whatever the letters have to stay inside: what clips them, and the leaf they are on. */
    inside: { what: string; box: Box }[];
    /** What lies on top of the letters, if anything does. */
    coveredBy?: string;
  }[];
  /** Whatever else words must not touch: pictures, and a corner that is turned over. */
  things: { what: string; box: Box }[];
  /** Leaves with a colour of their own and nothing on them. */
  bare: string[];
}

/** Runs in the page, so that a frame does not have to wait for this program. */
async function measure(frames: number[]): Promise<{ frame: number; layout: Layout }[]> {
  const { motionwright } = globalThis as unknown as GraphicPage;
  const stage = document.querySelector("[data-composition-id]") as Element;
  const canvas = new OffscreenCanvas(1, 1).getContext("2d") as OffscreenCanvasRenderingContext2D;

  const boxOf = ({ left, top, right, bottom }: Box): Box => ({ left, top, right, bottom });
  const nameOf = (element: Element) =>
    element.id ? `#${element.id}` : `<${element.localName} class="${element.className}">`;
  const isSeen = (element: Element) =>
    element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const isPainted = (element: Element) =>
    !/^(rgba\(.*, 0\)|transparent)$/.test(getComputedStyle(element).backgroundColor);

  const readText = (node: Text, holder: HTMLElement): Layout["texts"][number] => {
    const style = getComputedStyle(holder);
    const fontSize = Number.parseFloat(style.fontSize);
    // The browser's box for a run of letters is that of the font. Letters can reach further, above
    // all those that come from another font, so this takes the highest and lowest of these ones.
    canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const ink = canvas.measureText(node.data);
    const range = document.createRange();
    range.selectNodeContents(node);
    const runs = [...range.getClientRects()]
      .filter(({ width }) => width > 0)
      .map(({ left, right, top }) => ({
        left,
        right,
        top: top + ink.fontBoundingBoxAscent - ink.actualBoundingBoxAscent,
        bottom: top + ink.fontBoundingBoxAscent + ink.actualBoundingBoxDescent,
      }));

    const inside: { what: string; box: Box }[] = [];
    for (let at: Element | null = holder; at; at = at.parentElement) {
      const { overflow, clipPath } = getComputedStyle(at);
      if (overflow !== "visible" || clipPath !== "none") {
        inside.push({ what: nameOf(at), box: boxOf(at.getBoundingClientRect()) });
      }
    }
    let coveredBy: string | undefined;
    for (const { left, right, top, bottom } of runs) {
      const pile = document.elementsFromPoint((left + right) / 2, (top + bottom) / 2);
      if (pile[0] && !holder.contains(pile[0])) coveredBy ??= nameOf(pile[0]);
      const leaf = pile.find((element) => element !== holder && isPainted(element));
      if (leaf && !inside.some(({ what }) => what === nameOf(leaf))) {
        inside.push({ what: nameOf(leaf), box: boxOf(leaf.getBoundingClientRect()) });
      }
    }

    // The ink of each letter by itself, as a line with only low letters may lie close to the next.
    const letters: { sign: string; top: number; box: Box }[] = [];
    const collisions: string[] = [];
    if (new Set(runs.map(({ top }) => top)).size > 1) {
      for (const { segment, index } of new Intl.Segmenter().segment(node.data)) {
        range.setStart(node, index);
        range.setEnd(node, index + segment.length);
        const { left, right, top, width } = range.getBoundingClientRect();
        if (width === 0 || !segment.trim()) continue;
        const own = canvas.measureText(segment);
        const line = top + ink.fontBoundingBoxAscent;
        const box = {
          left: Math.max(left, left - own.actualBoundingBoxLeft),
          right: Math.min(right, left + own.actualBoundingBoxRight),
          top: line - own.actualBoundingBoxAscent,
          bottom: line + own.actualBoundingBoxDescent,
        };
        for (const other of letters) {
          if (
            other.top < top - fontSize * 0.3 &&
            other.box.bottom > box.top + 1 &&
            other.box.left < box.right - 1 &&
            box.left < other.box.right - 1
          ) {
            collisions.push(`${other.sign} and ${segment}`);
          }
        }
        letters.push({ sign: segment, box, top });
      }
    }

    // Runs of one line are at the same height, or nearly.
    const heights = runs.map(({ top }) => top).sort((a, b) => a - b);
    const steps = heights
      .slice(1)
      .map((height, at) => height - (heights[at] as number))
      .filter((step) => step > fontSize * 0.5);
    return {
      setting: holder.closest("[data-var-text]")?.getAttribute("data-var-text") ?? nameOf(holder),
      words: node.data,
      fontSize,
      runs,
      lines: steps.length + 1,
      collisions,
      inside,
      ...(coveredBy ? { coveredBy } : {}),
    };
  };

  const read = (): Layout => {
    const texts: Layout["texts"] = [];
    const walker = document.createTreeWalker(stage, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const holder = node.parentElement as HTMLElement;
      if (node.data.trim() && isSeen(holder)) texts.push(readText(node, holder));
    }
    const things = [...stage.querySelectorAll("img, [data-thing]")]
      .filter((element) => isSeen(element) && element.getClientRects().length > 0)
      .map((element) => ({ what: nameOf(element), box: boxOf(element.getBoundingClientRect()) }));
    // The ground of an end card is as wide as the picture, and may be without words.
    const bare = [...stage.querySelectorAll("*:not([data-thing], [data-thing] *)")]
      .filter((element) => isSeen(element) && isPainted(element))
      .filter((element) => element.getBoundingClientRect().width < innerWidth - 1)
      .filter((element) => {
        const { left, right, top, bottom } = element.getBoundingClientRect();
        const isOn = (box: Box) =>
          box.left < right && box.right > left && box.top < bottom && box.bottom > top;
        return ![...texts.flatMap(({ runs }) => runs), ...things.map(({ box }) => box)].some(isOn);
      });
    return {
      picture: { left: 0, top: 0, right: innerWidth, bottom: innerHeight },
      texts,
      things,
      bare: bare.map(nameOf),
    };
  };

  const found: { frame: number; layout: Layout }[] = [];
  for (const frame of frames) {
    const problem = await motionwright.show(frame);
    if (problem) throw new Error(problem.message);
    const layout = read();
    if (JSON.stringify(layout) !== JSON.stringify(found.at(-1)?.layout)) {
      found.push({ frame, layout });
    }
  }
  return found;
}

/** How near to the edge of the picture words may come, as a share of its width or height. */
const MARGIN = 0.03;

/** Everything that is wrong with a layout, in words. `values` are the texts that must be there. */
export function faultsIn({ picture, texts, things, bare }: Layout, values: Values): string[] {
  const faults = bare.map((what) => `${what} is there with nothing on it`);
  for (const [setting, words] of Object.entries(values)) {
    const found = texts.find((text) => text.setting === setting);
    if (words && found?.words !== words) faults.push(`${setting} does not show "${words}"`);
    if (!words && found) faults.push(`${setting} is empty and still shows "${found.words}"`);
  }
  const safe = {
    left: picture.right * MARGIN,
    top: picture.bottom * MARGIN,
    right: picture.right * (1 - MARGIN),
    bottom: picture.bottom * (1 - MARGIN),
  };
  for (const [at, { setting, runs, collisions, inside, coveredBy }] of texts.entries()) {
    if (runs.length === 0) faults.push(`${setting} takes no room`);
    if (coveredBy) faults.push(`${setting} is covered by ${coveredBy}`);
    if (collisions.length > 0) {
      faults.push(`the lines of ${setting} run into each other: ${collisions.join(", ")}`);
    }
    for (const run of runs) {
      if (!isInside(run, safe)) faults.push(`${setting} leaves the picture: ${say(run)}`);
      for (const { what, box } of inside) {
        if (!isInside(run, box)) {
          faults.push(`${setting} is cut off by ${what}: ${say(run)} is not in ${say(box)}`);
        }
      }
      for (const other of texts.slice(at + 1)) {
        if (other.runs.some((box) => touch(run, box))) {
          faults.push(`${setting} overlaps ${other.setting}`);
        }
      }
      for (const { what, box } of things) {
        if (touch(run, box)) faults.push(`${setting} overlaps ${what}`);
      }
    }
  }
  for (const { what, box } of things) {
    if (!isInside(box, safe)) faults.push(`${what} leaves the picture: ${say(box)}`);
  }
  return [...new Set(faults)];
}

/** The browser rounds the heights of a font to whole pixels. */
const SLACK = 1;
const isInside = (a: Box, b: Box) =>
  a.left >= b.left - SLACK &&
  a.top >= b.top - SLACK &&
  a.right <= b.right + SLACK &&
  a.bottom <= b.bottom + SLACK;
const touch = (a: Box, b: Box) =>
  a.left < b.right - SLACK &&
  b.left < a.right - SLACK &&
  a.top < b.bottom - SLACK &&
  b.top < a.bottom - SLACK;
const say = ({ left, top, right, bottom }: Box) =>
  `${[left, top, right, bottom].map(Math.round).join(" ")}`;

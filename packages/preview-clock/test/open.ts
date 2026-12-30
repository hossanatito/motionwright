// Opens a stage in Chrome, and reads from photographs of it which frames are on the screen.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ProjectState } from "../../../apps/desktop/src/real-app.ts";
import { renderers } from "../safety/hung.ts";
import { bundle, openChrome, type Server, serve, type Trouble } from "./browser.ts";
import { BITS, stripAt } from "./material.ts";
import type { Answers, Api } from "./page.ts";

export interface Opened {
  server: Server;
  /** Where a graphic's page is. Each has a host of its own, as the app gives it one. */
  pageOf(name: string): string;
  /** Runs in the page, with what `page.ts` holds there. */
  run<Args extends unknown[], Answer>(
    work: (preview: Api, ...args: Args) => Answer,
    ...args: Args
  ): Promise<Awaited<Answer>>;
  /** Waits until something is so in the page. */
  until<Args extends unknown[]>(
    what: string,
    work: (preview: Api, ...args: Args) => unknown,
    ...args: Args
  ): Promise<void>;
  /** What the stage shows and what was asked of it, for the message of a test that fails. */
  state(): Promise<string>;
  /** The frame that a layer's strip shows in a photograph, or nothing if it is not to be read. */
  photograph(...rows: number[]): Promise<(number | undefined)[]>;
  /** Whether what this finds is painted: a photograph is another one without it. */
  isPainted(selector: string): Promise<boolean>;
  /** How many pages have a process that does not rest. It takes a second to find out. */
  busyPages(): Promise<number>;
  /**
   * The graphics' frames that have gone so far, by what the browser itself says: the last address of the
   * graphic there, whether an empty page came after it, and when the frame went.
   */
  gone: { url: string; isEmpty: boolean; at: number }[];
  /** Another window hides this one until the answer is called. */
  hide(): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

/** GitHub's Windows machines are several times slower than most. */
const UNTIL_MS = 60_000;

export async function openStage(
  folder: string,
  size: { width: number; height: number },
  { args = [], trouble = {} }: { args?: string[]; trouble?: Trouble } = {},
): Promise<Opened> {
  await writeFile(join(folder, "page.js"), await bundle("page"));
  await writeFile(
    join(folder, "index.html"),
    `<!doctype html><meta charset="utf-8"><style>html, body { margin: 0; background: #262626 }</style>
<div id="stage" style="position:relative;width:${size.width}px;height:${size.height}px"></div>
<script type="module" src="page.js"></script>`,
  );
  const server = await serve(folder, trouble);
  const names =
    "--host-resolver-rules=MAP *.localhost 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost";
  const browser = await openChrome([names, ...args]);
  const page = await browser.newPage();
  const mistakes: string[] = [];
  page.on("pageerror", (error) => mistakes.push(String(error)));
  await page.setViewport(size);
  // The media and each graphic are of another site than the stage, as in the app. The graphics then
  // have processes of their own, and are drawn only where they can be seen.
  const address = server.address.replace("127.0.0.1", "localhost");
  await page.goto(`${address}/index.html`, { timeout: UNTIL_MS });
  await page.waitForFunction("globalThis.preview", { timeout: UNTIL_MS });

  const run: Opened["run"] = (work, ...args) =>
    page.evaluate(`(${work})(globalThis.preview, ...${JSON.stringify(args)})`) as never;
  const gone: Opened["gone"] = [];
  const addresses = new Map<unknown, string[]>();
  page.on("framenavigated", (frame) => {
    addresses.set(frame, [...(addresses.get(frame) ?? []).slice(-1), frame.url()]);
  });
  page.on("framedetached", (frame) => {
    const all = addresses.get(frame) ?? [];
    const url = all.findLast((one) => one !== "about:blank") ?? "";
    gone.push({ url, isEmpty: all.at(-1) === "about:blank", at: Date.now() });
  });
  const opened: Opened = {
    ...{ server, gone },
    pageOf: (name) =>
      `${server.address.replace("127.0.0.1", `${name}.localhost`)}/${name}/index.html`,
    run,
    async state() {
      const report = run((preview) => preview.report()).catch((error) => ({
        error: String(error),
      }));
      const late = sleep(10_000, { error: "The page did not answer in 10 s." });
      return JSON.stringify(await Promise.race([report, late]), null, 1);
    },
    async until(what, work, ...args) {
      const giveUp = Date.now() + UNTIL_MS;
      while (!(await run(work as never, ...args))) {
        if (Date.now() > giveUp) {
          throw new Error(`It did not happen in time: ${what}.\n${await opened.state()}`);
        }
        await new Promise((done) => setTimeout(done, 20));
      }
    },
    async photograph(...rows) {
      const picture = await page.screenshot({ encoding: "base64", type: "png" });
      const strips = rows.map((row) => stripAt(size, row));
      return (await page.evaluate(
        `(${readStrips})(${JSON.stringify([picture, strips, BITS])})`,
      )) as (number | undefined)[];
    },
    async isPainted(selector) {
      const before = await page.screenshot({ encoding: "base64" });
      const show = (visibility: string) =>
        page.evaluate(
          `for (const one of document.querySelectorAll(${JSON.stringify(selector)})) one.style.visibility = ${JSON.stringify(visibility)}`,
        );
      await show("hidden");
      const without = await page.screenshot({ encoding: "base64" });
      await show("");
      return before !== without;
    },
    async busyPages() {
      const session = await browser.target().createCDPSession();
      const before = await renderers(session);
      await sleep(1000);
      const now = await renderers(session);
      await session.detach();
      return [...now].filter(([id, time]) => time - (before.get(id) ?? time) > 0.15).length;
    },
    async hide() {
      const other = await browser.newPage();
      await other.bringToFront();
      await opened.until("the hidden window", () => document.hidden);
      return async () => {
        await page.bringToFront();
        await other.close();
        await opened.until("the window", () => !document.hidden);
      };
    },
    async close() {
      await browser.close();
      await server.close();
      if (mistakes.length > 0) throw new Error(`The page made mistakes: ${mistakes.join("\n")}`);
    },
  };
  return opened;
}

/** Runs in the page. */
async function readStrips([picture, strips, bits]: [string, ReturnType<typeof stripAt>[], number]) {
  const bytes = Uint8Array.from(atob(picture), (letter) => letter.charCodeAt(0));
  const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  const canvas = new OffscreenCanvas(image.width, image.height);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("There is no canvas.");
  context.drawImage(image, 0, 0);
  return strips.map(({ x, y, square }) => {
    const squares = Array.from({ length: bits + 2 }, (_, index) => {
      const middle = [x + (index + 0.5) * square, y + square / 2] as const;
      const [red = 0] = context.getImageData(
        Math.round(middle[0]),
        Math.round(middle[1]),
        1,
        1,
      ).data;
      return red > 170 ? 1 : red < 85 ? 0 : undefined;
    });
    if (squares[0] !== 1 || squares.at(-1) !== 0 || squares.includes(undefined)) return null;
    return squares.slice(1, -1).reduce<number>((frame, bit) => frame * 2 + (bit ?? 0), 0);
  });
}

export const media = (address: string, names: string[]): Answers["views"] =>
  Object.fromEntries(names.map((name) => [name, { videoUrl: `${address}/${name}.mp4` }]));

export type { ProjectState };

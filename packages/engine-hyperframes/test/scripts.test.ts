import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GraphicTarget } from "@motionwright/engine-api";
import { launchChrome, openPreview } from "@motionwright/engine-api/conformance";
import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { hyperframes } from "../src/index.ts";
import { FRAME_RATE, neverCancelled, newProject, run } from "./tools.ts";

// Which trouble in a graphic's scripts stops the work, and which does not. A graphic that draws well
// must not be refused, and one that has failed must not end up in a video.

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const SIZE = { width: 320, height: 180 };

let project: Awaited<ReturnType<typeof newProject>>;
let browser: Browser;
beforeAll(async () => {
  project = await newProject();
  browser = await launchChrome(project.ctx.chromePath);
});
afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    await project?.remove();
  }
});

/** A graphic a second long with this in its page, and these files beside it. */
async function newGraphic(
  name: string,
  { head = "", body = "" }: { head?: string; body?: string },
  files: Record<string, string> = {},
): Promise<GraphicTarget> {
  const folder = join(project.root, "graphics", name);
  await mkdir(join(folder, "src"), { recursive: true });
  const stage = `data-composition-id="g" data-start="0" data-duration="1" data-width="1920" data-height="1080"`;
  const page = `<!doctype html>
<html><head>${head}</head><body><div ${stage}><div id="a">Hello</div>
${body}</div></body></html>`;
  for (const [file, text] of Object.entries({ "index.html": page, ...files })) {
    await writeFile(join(folder, "src", file), text);
  }
  return { ...project.target, folder, size: SIZE };
}

/** A render, a still and a description, each settled. */
async function useAll(target: GraphicTarget) {
  const { ctx, root } = project;
  const output = join(root, `${target.folder.split(/[\\/]/).at(-1)}`);
  const range = { from: 0, to: 3, format: "prores4444", output: `${output}.mov` } as const;
  const still = { ...target, frame: 2, output: `${output}.png` };
  const [rendered, drawn, described] = await Promise.allSettled([
    hyperframes.render(ctx, { ...target, ...range }, neverCancelled()),
    hyperframes.still(ctx, still, neverCancelled()),
    hyperframes.describe(ctx, { folder: target.folder, frameRate: FRAME_RATE }),
  ]);
  if (described.status === "rejected") throw described.reason;
  const left = [range.output, still.output].filter((file) => existsSync(file));
  return { rendered, drawn, described: described.value, left };
}

const errorsIn = ({ problems }: { problems: { severity: string }[] }) =>
  problems.filter(({ severity }) => severity === "error");

/** What a preview says until frame 2 has been shown and `lull` milliseconds have passed. */
async function previewOf(target: GraphicTarget, lull = 600) {
  const prepared = await hyperframes.preparePreview(project.ctx, target);
  const preview = await openPreview(browser, prepared, SIZE);
  try {
    await preview.waitForReady();
    await preview.show(2);
    await preview.waitForShown(2);
    await new Promise((done) => setTimeout(done, lull));
    return await preview.events();
  } finally {
    await preview.close();
  }
}
const FINE = [
  { type: "ready", length: 30 },
  { type: "shown", frame: 2 },
];

describe("a graphic that draws well is not refused", () => {
  test.each<[string, string]>([
    [
      // HyperFrames pauses every video, to show the right frame of it itself.
      "a video that is told to play and then paused",
      `<video id="v" muted src="clip.webm"></video><script>v.play(); v.pause();</script>`,
    ],
    [
      "a video that is told to play and then given another file",
      `<video id="v" muted src="clip.webm"></video><script>v.play(); v.src = "clip.webm";</script>`,
    ],
    [
      "a video that is told to play and then taken away",
      `<video id="v" muted src="clip.webm"></video><script>v.play(); v.remove();</script>`,
    ],
    [
      "a view transition that is skipped",
      `<script>document.startViewTransition(() => {}).skipTransition()</script>`,
    ],
    [
      "errors that it handles itself",
      `<script>
         addEventListener("error", (event) => event.preventDefault());
         addEventListener("unhandledrejection", (event) => event.preventDefault());
         Promise.reject(new Error("known"));
         addEventListener("hf-seek", () => { setTimeout(() => { throw new Error("known") }) });
         throw new Error("known");
       </script>`,
    ],
    [
      "a promise that is rejected first and caught a little later",
      `<script>
         const load = Promise.reject(new Error("no such data"));
         setTimeout(() => load.catch(() => {}), 30);
       </script>`,
    ],
    [
      "two loads that start together, with the second allowed to fail",
      `<script>
         const load = (ms, fails) => new Promise((done, fail) => setTimeout(fails ? fail : done, ms, new Error("gone")));
         const needed = load(60), optional = load(5, true);
         (async () => { await needed; try { await optional } catch {} })();
       </script>`,
    ],
  ])("%s", async (name, body) => {
    const target = await newGraphic(name.replaceAll(" ", "").slice(-20), { body });
    const clip = join(target.folder, "src", "clip.webm");
    await run(project.ctx.ffmpegPath, [
      ...["-v", "error", "-f", "lavfi", "-i", "color=c=green:s=64x64:d=1"],
      ...["-c:v", "libvpx-vp9", clip],
    ]);
    const { rendered, drawn, described } = await useAll(target);
    expect(rendered).toEqual({ status: "fulfilled", value: { frames: 3 } });
    expect(drawn.status).toBe("fulfilled");
    expect(described).toEqual({ length: 30, settings: [], problems: [] });
    expect(await previewOf(target)).toEqual(FINE);
  });

  test("whatever browsers complain of, and whatever it handles itself", async () => {
    const target = await newGraphic(
      "complaints",
      {
        head: `
<link rel="stylesheet" href="https://fonts.example/css2?family=Inter">
<style>@font-face { font-family: Far; src: url(https://fonts.example/far.woff2) } #a { font-family: Far }</style>
<script src="https://cdn.example/lib.js"></script>
<script src="gsap.min.js"></script>`,
        body: `
<img src="optional.png">
<video autoplay muted loop src="none.webm"></video>
<script>
  console.warn("careful"); console.error("oh no");
  import("./none.js").catch(() => console.warn("done without"));
  new ResizeObserver(() => { a.style.height = a.offsetHeight + 1 + "px" }).observe(a);
  const moving = a.animate([{ opacity: 0 }, { opacity: 1 }], 500);
  moving.finished.then(() => {});
  moving.cancel();
  gsap.to(a, { x: 9 });
</script>`,
      },
      // The licence does not let MotionWright have the real one, not even for a test.
      { "gsap.min.js": `window.gsap = { to: (what, { x }) => { what.style.left = x + "px" } };` },
    );
    const { rendered, drawn, described } = await useAll(target);
    expect(rendered).toEqual({ status: "fulfilled", value: { frames: 3 } });
    expect(drawn.status).toBe("fulfilled");
    expect(described.length).toBe(30);
    expect(errorsIn(described)).toEqual([]);
    expect(await previewOf(target)).toEqual(FINE);
  });
});

describe("a script in a file that fails", () => {
  const STARTED = "One of the graphic's scripts failed as it started.";
  test.each([
    ["at once", "\n\nnothing.here();", "ReferenceError: nothing is not defined"],
    ["in a promise", "\n\nPromise.reject(new Error('no data'));", "Error: no data"],
    [
      "later, as it waits for something",
      "\n(async () => { await 1;\n null.x })();",
      "TypeError: Cannot read properties of null (reading 'x')",
    ],
    ["because it cannot be read", "\n\nlet x = ;", "SyntaxError: Unexpected token ';'"],
  ])("stops the work and is named, with its line: %s", async (name, script, message) => {
    for (const [way, body] of [
      ["tag", '<script src="part%20one.js"></script>'],
      [
        "added",
        `<script>
           const more = document.createElement("script");
           more.src = "part%20one.js";
           document.head.append(more);
         </script>`,
      ],
    ]) {
      const files = { "part one.js": script };
      const target = await newGraphic(`${name.slice(0, 5)} ${way}`, { body }, files);
      const whole = `${STARTED} ${message} (src/part one.js, line 3)`;
      project.logged.length = 0;
      project.graphicLogged.length = 0;
      const { rendered, drawn, described, left } = await useAll(target);
      // On Windows, this once took too long to load. The log says what it was waiting for.
      const story = [way, ...project.logged, ...project.graphicLogged].join("\n");
      expect(rendered, story).toMatchObject({ status: "rejected", reason: { message: whole } });
      expect(drawn, story).toMatchObject({ status: "rejected", reason: { message: whole } });
      expect(left).toEqual([]);
      const found = { severity: "error", message, file: "src/part one.js", line: 3 };
      expect(described).toEqual({ length: 30, settings: [], problems: [found] });

      const events = await previewOf(target);
      expect(events.filter(({ type }) => type !== "shown")).toEqual([
        { type: "ready", length: 30 },
        { type: "problem", message: whole },
      ]);
    }
  });

  test("is named too if the graphic never gets ready because of it", async () => {
    const body = `<script>window.__hfTimelinesBuilding = true</script><script src="build.js"></script>`;
    const target = await newGraphic("building", { body }, { "build.js": "nothing.here()" });
    const { rendered, described } = await useAll(target);
    const message = "ReferenceError: nothing is not defined";
    expect(rendered).toMatchObject({
      reason: { message: expect.stringContaining(`${message} (src/build.js, line 1)`) },
    });
    const found = { severity: "error", message, file: "src/build.js", line: 1 };
    expect(described).toEqual({ settings: [], problems: [found] });
  });
});

// The one way left for a script's file to get into a page without the plugin's mark.
test("a preview says so if it cannot tell which script failed", async () => {
  const body = `<script>document.write('<script src="old.js"><\\/script>')</script>`;
  const target = await newGraphic("written", { body }, { "old.js": "nothing.here()" });
  const { rendered } = await useAll(target);
  const reason = {
    message: expect.stringContaining("nothing is not defined (src/old.js, line 1)"),
  };
  expect(rendered).toMatchObject({ status: "rejected", reason });
  const problems = (await previewOf(target)).filter(({ type }) => type === "problem");
  expect(problems).toMatchObject([{ message: expect.stringMatching(/does not say which/) }]);
});

// Such a page would keep the helper busy for minutes if it were searched carelessly.
test("a page full of tags and comments that never end is read quickly", async () => {
  const target = await newGraphic("tags", { body: `<!--${"<script <!--".repeat(100_000)}` });
  const began = performance.now();
  const prepared = await hyperframes.preparePreview(project.ctx, target);
  expect(performance.now() - began).toBeLessThan(5000);
  expect(existsSync(prepared.root)).toBe(true);
});

test("a style sheet that cannot be loaded is reported, and the graphic is described", async () => {
  const sheets = ["https://fonts.example/css2?family=Inter", "none.css"];
  const head = sheets.map((sheet) => `<link rel="stylesheet" href="${sheet}">`).join("");
  const target = await newGraphic("style sheets", { head });
  const { rendered, described } = await useAll(target);
  expect(rendered.status).toBe("fulfilled");
  const message = "This file could not be loaded.";
  expect(described.length).toBe(30);
  expect(described.problems).toEqual(
    expect.arrayContaining([
      { severity: "warning", message: `${message} (${sheets[0]})` },
      { severity: "warning", message, file: "src/none.css" },
    ]),
  );
  expect(described.problems).toHaveLength(2);
});

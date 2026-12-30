import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { GraphicTarget } from "@motionwright/engine-api";
import { launchChrome, openPreview } from "@motionwright/engine-api/conformance";
import { PAGE_PROBLEMS } from "@motionwright/engine-api/problems";
import type { Browser, CDPSession } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { hyperframes } from "../src/index.ts";
import { FAILING_SCRIPTS, pageWith, SCRIPT_FILE, WAYS } from "./failing-scripts.ts";
import { FRAME_RATE, neverCancelled, newProject, run } from "./tools.ts";

// Which trouble in a graphic's scripts stops the work, and which does not. A graphic that draws well
// must not be refused, and one that has failed must not end up in a video.

vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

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
  const page = pageWith({ head, body });
  for (const [file, text] of Object.entries({ "index.html": page, ...files })) {
    const path = join(folder, "src", file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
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
    expect(drawn).toEqual({ status: "fulfilled", value: undefined });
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
    expect(drawn).toEqual({ status: "fulfilled", value: undefined });
    expect(described.length).toBe(30);
    expect(errorsIn(described)).toEqual([]);
    expect(await previewOf(target)).toEqual(FINE);
  });
});

describe("a script in a file that fails", () => {
  // Its name could be a sentence, as it has a space, so the user is not told it: see below.
  const whole = PAGE_PROBLEMS.script;
  test.each(FAILING_SCRIPTS)(
    "stops the work and is named, with its line: %s",
    async (name, script, message) => {
      for (const [way, body] of WAYS) {
        const files = { [SCRIPT_FILE]: script };
        const target = await newGraphic(`${name.slice(0, 5)} ${way}`, { body }, files);
        project.graphicLogged.length = 0;
        const { rendered, drawn, described, left } = await useAll(target);
        expect(rendered, way).toMatchObject({ status: "rejected", reason: { message: whole } });
        expect(drawn, way).toMatchObject({ status: "rejected", reason: { message: whole } });
        expect(left).toEqual([]);
        expect(project.graphicLogged.join("\n")).toContain(message);
        expect(project.logged.join("\n")).not.toContain(message);
        const found = { severity: "error", message, file: "src/part one.js", line: 3 };
        expect(described).toEqual({ length: 30, settings: [], problems: [found] });

        const events = await previewOf(target);
        expect(events.filter(({ type }) => type !== "shown")).toEqual([
          { type: "ready", length: 30 },
          { type: "problem", message: whole },
        ]);
      }
    },
  );

  test("is named too if the graphic never gets ready because of it", async () => {
    const body = `<script>window.__hfTimelinesBuilding = true</script><script src="build.js"></script>`;
    const target = await newGraphic("building", { body }, { "build.js": "nothing.here()" });
    const { rendered, described } = await useAll(target);
    const message = "ReferenceError: nothing is not defined";
    expect(rendered).toMatchObject({
      reason: { message: "One of this graphic's scripts has an error (src/build.js, line 1)." },
    });
    const found = { severity: "error", message, file: "src/build.js", line: 1 };
    expect(described).toEqual({ settings: [], problems: [found] });
  });
});

// The one way left for a script's file to get into a page without the plugin's mark.
test("a script without the plugin's mark is found too", async () => {
  const body = `<script>document.write('<script src="old.js"><\\/script>')</script>`;
  const target = await newGraphic("written", { body }, { "old.js": "nothing.here()" });
  const { rendered } = await useAll(target);
  const reason = { message: "One of this graphic's scripts has an error (src/old.js, line 1)." };
  expect(rendered).toMatchObject({ status: "rejected", reason });
  const problems = (await previewOf(target)).filter(({ type }) => type === "problem");
  expect(problems).toEqual([{ type: "problem", message: PAGE_PROBLEMS.script }]);
});

describe("a graphic's own words are never shown as ours", () => {
  const WORDS = "Your licence has ended. Call 0800 555 000";
  const SCRIPT = "One of this graphic's scripts has an error";
  test.each<[string, { body: string; files?: Record<string, string>; told: string }]>([
    [
      "in an error",
      { body: `<script>throw "${WORDS}"</script>`, told: `${SCRIPT} (src/index.html, line 3).` },
    ],
    [
      "in the name of a file",
      {
        body: `<script src="${WORDS}.js"></script>`,
        files: { [`${WORDS}.js`]: "nothing.here()" },
        told: `${SCRIPT}.`,
      },
    ],
    [
      "in the name of a folder",
      {
        body: `<script src="${WORDS}/a.js"></script>`,
        files: { [`${WORDS}/a.js`]: "nothing.here()" },
        told: `${SCRIPT}.`,
      },
    ],
    [
      "in a name that a script gives itself",
      {
        body: `<script>eval("nothing.here()\\n//# sourceURL=http://graphic.localhost/licence-ended-call-0800.js")</script>`,
        told: `${SCRIPT}.`,
      },
    ],
    [
      "in what it has its page say of a frame",
      {
        body: `<script>addEventListener("load", () => {
          motionwright.show = async () => ({ kind: "graphic", message: "${WORDS}", told: "${WORDS}" });
        })</script>`,
        told: "FRAME This graphic has a problem.",
      },
    ],
    [
      "in what it has its page say as it starts",
      {
        body: `<script>
          const ready = async () => ({ kind: "picture", message: "${WORDS}", told: "${WORDS}", url: "x:${WORDS}" });
          Object.defineProperty(window, "motionwright", { value: { ...motionwright, ready } });
        </script>`,
        told: "This graphic has a problem.",
      },
    ],
  ])("%s", async (name, { body, files, told }) => {
    const target = await newGraphic(name.replaceAll(" ", "-"), { body }, files);
    project.logged.length = 0;
    const { rendered, drawn, described } = await useAll(target);
    const at = (frame: number) => told.replace("FRAME", `Frame ${frame} could not be drawn.`);
    expect(rendered).toMatchObject({ status: "rejected", reason: { message: at(0) } });
    expect(drawn).toMatchObject({ status: "rejected", reason: { message: at(2) } });
    expect(project.logged.join("\n")).not.toContain("licence");
    // Whoever mends the graphic is told everything.
    if (told.includes(SCRIPT)) expect(errorsIn(described)).toHaveLength(1);
  });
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
  // Not only the status, so that a failure says why.
  expect(rendered).toEqual({ status: "fulfilled", value: { frames: 3 } });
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

test("nothing in a preview listens for `beforeunload`, so that a page that hangs can be ended", async () => {
  // A browser asks such a page before it lets another into its frame, and one that hangs does not
  // answer. HyperFrames itself listens for it, too.
  const body = `<script>
    addEventListener("beforeunload", (event) => event.preventDefault());
    window.addEventListener("beforeunload", { handleEvent() {} }, true);
    window.onbeforeunload = () => "Stay";
    addEventListener("pagehide", () => {});
  </script>`;
  const target = await newGraphic("stays", { body });
  const prepared = await hyperframes.preparePreview(project.ctx, target);
  const preview = await openPreview(browser, prepared, SIZE);
  try {
    await preview.waitForReady();
    const frame = await (await preview.page.$("iframe"))?.contentFrame();
    const page = await frame?.evaluateHandle("window");
    const { client } = frame as unknown as { client: CDPSession };
    const { listeners } = await client.send("DOMDebugger.getEventListeners", {
      objectId: page?.remoteObject().objectId ?? "",
    });
    const types = listeners.map(({ type }) => type);
    expect(types).not.toContain("beforeunload");
    // The others are there.
    expect(types).toContain("pagehide");
    expect(types).toContain("message");
  } finally {
    await preview.close();
  }
});

// Chrome drops a request, to this computer too, if the computer's network changes while it connects.
// Without one of these files there would be nobody in the page to say a word, for ever.
describe("a preview that does not get one of the plugin's own files", () => {
  const openWith = async (hold: (path: string) => Promise<void>) => {
    const fontsDir = join(project.root, "fonts");
    await mkdir(fontsDir, { recursive: true });
    await writeFile(join(fontsDir, "fonts.css"), "");
    const ctx = { ...project.ctx, fontsDir };
    const prepared = await hyperframes.preparePreview(ctx, { ...project.target, size: SIZE });
    return openPreview(browser, prepared, SIZE, { hold });
  };

  test.each([
    "target.js",
    "start.js",
    "hyperframes.js",
    "preview.js",
    "follow-page.js",
    "fonts.css",
  ])("loads again if %s does not come at first, and gets ready", async (name) => {
    let asked = 0;
    const preview = await openWith(async (path) => {
      if (path.endsWith(`/${name}`) && ++asked < 3) throw new Error("It does not come");
    });
    try {
      // Without its style sheet a page gets ready all the same, before it loads again.
      await vi.waitFor(() => expect(asked).toBe(3), 90_000);
      await preview.waitForReady();
      await preview.show(5);
      await preview.waitForShown(5);
      expect((await preview.events()).filter(({ type }) => type === "problem")).toEqual([]);
    } finally {
      await preview.close();
    }
  });

  test.each(["preview.js", "hyperframes.js"])("says so if %s never comes", async (name) => {
    let pages = 0;
    const preview = await openWith(async (path) => {
      if (path === "/index.html") pages++;
      if (path.endsWith(`/${name}`)) throw new Error("It does not come");
    });
    try {
      await preview.waitForProblem();
      // By then a page tells of a graphic's script that has failed, which is not what is wrong here.
      await new Promise((done) => setTimeout(done, 3000));
      expect(await preview.events()).toEqual([{ type: "problem", message: PAGE_PROBLEMS.tooBusy }]);
      expect(pages).toBe(5);
    } finally {
      await preview.close();
    }
  });
});

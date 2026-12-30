import { link, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { launchChrome, openPreview } from "@motionwright/engine-api/conformance";
import { PAGE_PROBLEMS } from "@motionwright/engine-api/problems";
import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { hyperframes } from "../src/index.ts";
import { differenceOf, FRAME_RATE, neverCancelled, newProject, run } from "./tools.ts";

// A frame has to look the same in a still, in a render and in the preview, whatever was shown
// before it. These graphics are the ways that can go wrong.

vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

const SIZE = { width: 320, height: 180 };

let project: Awaited<ReturnType<typeof newProject>>;
let browser: Browser;
/** Noise around one green, so that no picture is quick to decode. `huge` is one HyperFrames missed. */
const PICTURES = { "photo.png": "1920x1080", "huge.png": "5000x5000" };

beforeAll(async () => {
  project = await newProject();
  browser = await launchChrome(project.ctx.chromePath);
  for (const [name, size] of Object.entries(PICTURES)) {
    await run(project.ctx.ffmpegPath, [
      ...["-v", "error", "-f", "lavfi", "-i", `color=c=0x00ff00:s=${size},noise=alls=12:allf=t`],
      ...["-frames:v", "1", join(project.root, name)],
    ]);
  }
});
afterAll(async () => {
  // The pictures are large, so they go even if Chrome cannot be closed.
  try {
    await browser?.close();
  } finally {
    await project?.remove();
  }
});

interface Parts {
  body?: string;
  css?: string;
  script?: string;
}

/** A graphic a second long with this in it, and beside it whichever of the pictures it names. */
async function newGraphic(name: string, { body = "", css = "", script = "" }: Parts) {
  const folder = join(project.root, "graphics", name);
  await mkdir(join(folder, "src"), { recursive: true });
  for (const picture of Object.keys(PICTURES)) {
    if (![body, css, script].some((part) => part.includes(picture))) continue;
    // Not a copy, as these take up most of the room that the tests need.
    await link(join(project.root, picture), join(folder, "src", picture));
  }
  await writeFile(
    join(folder, "src", "index.html"),
    `<!doctype html>
<html><head><style>
  html, body { margin: 0; overflow: hidden }
  #stage { position: relative; width: 100vw; height: 100vh; overflow: hidden }
  #a { position: absolute; left: 0; top: 0; width: 100%; height: 100% }
  ${css}
</style></head><body>
<div id="stage" data-composition-id="g" data-start="0" data-duration="1" data-width="1920" data-height="1080">
${body}
</div>
<script>
  const a = document.querySelector("#a");
  /** Calls this with the time in milliseconds, for every frame. */
  const everyFrame = (draw) => {
    const loop = () => { requestAnimationFrame(loop); draw(performance.now()) };
    loop();
  };
  ${script}
</script></body></html>`,
  );
  return folder;
}

async function pixels(file: string): Promise<Buffer> {
  const { ctx } = project;
  return run(ctx.ffmpegPath, [
    "-v",
    "error",
    "-i",
    file,
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgba",
    "-",
  ]);
}

/** The share of a picture that is painted green, from 0 to 1. */
function greenShare(picture: Buffer): number {
  let green = 0;
  for (let at = 0; at < picture.length; at += 4) {
    if ((picture[at + 1] as number) > 150 && (picture[at + 3] as number) > 200) green++;
  }
  return green / (picture.length / 4);
}

/** The most any pixel differs by, from 0 to 255. */
function largestGap(one: Buffer, other: Buffer): number {
  expect(one.length).toBe(other.length);
  let largest = 0;
  for (const [at, value] of one.entries()) {
    largest = Math.max(largest, Math.abs(value - (other[at] as number)));
  }
  return largest;
}

/** Every one of these frames, drawn in each of the three ways. */
async function drawAll(folder: string, frames: number[]) {
  const { ctx, root, target } = project;
  const request = { ...target, folder, size: SIZE };
  const name = folder.slice(folder.lastIndexOf("graphics") + 9);

  const sequence = join(root, `${name} frames`);
  const range = { from: 0, to: 14, format: "png-sequence", output: sequence } as const;
  await hyperframes.render(ctx, { ...request, ...range }, neverCancelled());
  const rendered: Buffer[] = [];
  for (const file of (await readdir(sequence)).sort()) {
    rendered.push(await pixels(join(sequence, file)));
  }

  const prepared = await hyperframes.preparePreview(ctx, request);
  const page = await openPreview(browser, prepared, SIZE);
  const drawn: (Record<"render" | "still" | "preview", Buffer> & {
    frame: number;
    /** Every frame of the render, from 0 on. */
    rendered: Buffer[];
  })[] = [];
  try {
    await page.waitForReady();
    // From a frame far away, so that nothing left over from the one before can help.
    for (const frame of frames) {
      const output = join(root, `${name} ${frame}.png`);
      await hyperframes.still(ctx, { ...request, frame, output }, neverCancelled());
      await page.show(frame);
      await page.waitForShown(frame);
      const shown = join(root, `${name} preview ${frame}.png`);
      await writeFile(shown, await page.page.screenshot({ omitBackground: true }));
      drawn.push({
        frame,
        rendered,
        render: rendered[frame] as Buffer,
        still: await pixels(output),
        preview: await pixels(shown),
      });
    }
  } finally {
    await page.close();
    await rm(prepared.root, { recursive: true, force: true });
  }
  return drawn;
}

/**
 * A render and a still come from two Chromes. Where a graphics card paints, as on a Mac, the two can
 * be a level or two apart, which nobody sees. Another moment is far more than that apart.
 */
const PAINTING = 2;

function expectSameInAll(drawn: Awaited<ReturnType<typeof drawAll>>) {
  for (const { frame, rendered, render, still, preview } of drawn) {
    const apart = differenceOf(render, still, SIZE.width);
    // Tells a still of another moment from one that is only painted in another way.
    const nearest = () => {
      const counts = rendered.map((other) => differenceOf(other, still, SIZE.width).count);
      return `The still is most like frame ${counts.indexOf(Math.min(...counts))} of the render`;
    };
    expect(
      apart.most,
      `frame ${frame} of the render and its still: ${apart.text}. ${apart.most > PAINTING ? nearest() : ""}`,
    ).toBeLessThanOrEqual(PAINTING);
    expect(
      largestGap(render, preview),
      `frame ${frame} in the preview: ${differenceOf(render, preview, SIZE.width).text}`,
    ).toBeLessThanOrEqual(PAINTING);
  }
}

/** Frame 5 is the first that shows the picture. */
const FROM_FRAME_5 = "detail.time > 4.5 / 30";

test.each([
  [
    "named by an <img>",
    {
      body: '<img id="a" src="data:image/svg+xml,<svg xmlns=\'http://www.w3.org/2000/svg\'/>">',
      script: "a.src = NAME",
    },
  ],
  [
    "set as a background",
    { body: '<div id="a">', script: 'a.style.background = "URL center/cover"' },
  ],
  [
    "in a style sheet, on something hidden until then",
    {
      body: '<div id="a" hidden>',
      css: "#a::before { content: ''; position: absolute; inset: 0; background: URL center/cover }",
      script: "a.hidden = false",
    },
  ],
  [
    "in an <svg>",
    {
      body: '<svg id="a" viewBox="0 0 16 9"><image width="16" height="9" preserveAspectRatio="none"/></svg>',
      script: 'a.firstChild.setAttribute("href", NAME)',
    },
  ],
])("a picture that first shows part-way is in its first frame: %s", async (how, parts) => {
  for (const picture of Object.keys(PICTURES)) {
    const place = (text = "") =>
      text.replace("NAME", `"${picture}"`).replace("URL", `url(${picture})`);
    const script = `addEventListener("hf-seek", ({ detail }) => {
      if (${FROM_FRAME_5}) { ${place(parts.script)} }
    })`;
    const folder = await newGraphic(`${picture} ${how.replace(/\W+/g, " ")}`, {
      body: place(parts.body),
      css: place("css" in parts ? parts.css : ""),
      script,
    });
    const drawn = await drawAll(folder, [4, 5, 6, 12]);
    const shares = (["render", "still", "preview"] as const).map((way) =>
      drawn.map((pictures) => greenShare(pictures[way])),
    );
    expect(shares, picture).toEqual([
      [0, 1, 1, 1],
      [0, 1, 1, 1],
      [0, 1, 1, 1],
    ]);
    expectSameInAll(drawn);
  }
});

const BAR = "#a { width: 10%; background: #0f0 }";
const CANVAS = '<canvas id="a" width="320" height="180"></canvas>';
const PAINT = 'const c = a.getContext("2d"); c.fillStyle = "#0f0";';

test.each([
  [
    "a canvas drawn from the clock",
    {
      body: CANVAS,
      script: `${PAINT} const began = performance.now(), start = Date.now();
        everyFrame((ms) => {
          c.clearRect(0, 0, 320, 180);
          c.fillRect((ms - began) / 1000 * 288, 0, 32, 90);
          c.fillRect((new Date() - start) / 1000 * 288, 90, 32, 90);
        })`,
    },
  ],
  [
    "random numbers",
    {
      body: CANVAS,
      script: `${PAINT} everyFrame((ms) => {
          c.clearRect(0, 0, 320, 180);
          for (let i = 0; i < 9; i++) c.fillRect(Math.random() * 300, Math.random() * 160, 20, 20);
        })`,
    },
  ],
  [
    "a CSS animation",
    {
      body: '<div id="a">',
      css: `${BAR} #a { animation: move 1s linear both } @keyframes move { to { left: 90% } }`,
    },
  ],
  [
    "a Web Animation",
    {
      body: '<div id="a">',
      css: BAR,
      script: 'a.animate([{ left: "0%" }, { left: "90%" }], { duration: 1000, fill: "both" })',
    },
  ],
  [
    // It waits for Chrome to paint the layer, and then for two animation frames if that is not told.
    "an effect that HyperFrames makes from a layer's own pixels",
    {
      body: `<div id="a" data-vfx-chain='{ "version": 1, "nodes": [{ "id": "wave", "type": "wave-warp", "params": { "height": 0 } }] }'>
        <canvas layoutsubtree class="hf-vfx-src"><div class="hf-vfx-in"><p></p></div></canvas></div>`,
      css: `.hf-vfx-src, .hf-vfx-in { position: absolute; width: 320px; height: 180px }
        p { position: absolute; margin: 0; width: 32px; height: 100%; background: #0f0; animation: move 1s linear both }
        @keyframes move { from { left: 0 } to { left: 288px } }`,
    },
  ],
  [
    "a drawing that HyperFrames is asked to wait for",
    {
      body: '<div id="a">',
      css: BAR,
      script: `addEventListener("hf-seek", ({ detail }) => detail.waitUntil(new Promise((done) =>
          setTimeout(() => { a.style.left = detail.time * 90 + "%"; done() }, 60))))`,
    },
  ],
])("a frame looks the same drawn in any way: %s", async (how, parts) => {
  const drawn = await drawAll(await newGraphic(how, parts), [12, 5, 6]);
  expectSameInAll(drawn);
  const [twelve, five, six] = drawn.map(({ render }) => render) as [Buffer, Buffer, Buffer];
  expect(greenShare(five)).toBeGreaterThan(0.02);
  expect(largestGap(five, six), "it moves").toBeGreaterThan(100);
  // So a still of the frame before or after, or with its random numbers, could not pass as this one.
  for (const { frame, rendered, still } of drawn) {
    for (const other of [frame - 1, frame + 1]) {
      const { most } = differenceOf(rendered[other] as Buffer, still, SIZE.width);
      expect(most, `the still of frame ${frame} is not frame ${other}`).toBeGreaterThan(100);
    }
  }
  if (how === "random numbers") return;
  // The left edge of what is drawn, which goes from 0 to 288 in a second.
  for (const [frame, picture] of [
    [5, five],
    [6, six],
    [12, twelve],
  ] as const) {
    for (const row of [40, 140]) {
      const line = picture.subarray(row * 320 * 4, (row + 1) * 320 * 4);
      const edge = Array.from({ length: 320 }, (_, x) => x).find(
        (x) => (line[x * 4 + 3] as number) > 128,
      );
      expect(
        Math.abs((edge ?? -99) - (frame / FRAME_RATE.num) * 288),
        `frame ${frame}`,
      ).toBeLessThan(2);
    }
  }
});

describe("a graphic that fails while it is drawn", () => {
  const draw = async (name: string, script: string, to = 10) => {
    const folder = await newGraphic(name, { body: '<div id="a">', script });
    const output = join(project.root, `${name}.mov`);
    const range = { from: 0, to, format: "prores4444", output } as const;
    const request = { ...project.target, folder, size: SIZE };
    project.logged.length = 0;
    project.graphicLogged.length = 0;
    const rendering = hyperframes.render(project.ctx, { ...request, ...range }, neverCancelled());
    return { rendering, request };
  };
  const atFrame = (frame: number, script: string) =>
    `addEventListener("hf-seek", ({ detail }) => { if (detail.time > ${(frame - 0.5) / 30}) ${script} })`;

  test.each([
    ["a script", atFrame(5, "nothing.here()")],
    ["an animation frame", "everyFrame((ms) => { if (ms > 150) nothing.here() })"],
    ["a promise", atFrame(9, "Promise.reject(new Error('nothing is here'))")],
    [
      "work it was to wait for",
      atFrame(5, "detail.waitUntil(Promise.reject(new Error('nothing')))"),
    ],
  ])("stops the render, and is in the log: %s", async (name, script) => {
    const { rendering } = await draw(name, script);
    await expect(rendering).rejects.toThrow(
      /^Frame [59] could not be drawn\. One of this graphic's scripts has an error( \(src\/index\.html, line \d+\))?\.$/,
    );
    // Words from a graphic are kept apart, as the app's log file must not hold them.
    expect(project.graphicLogged.join("\n")).toMatch(/nothing/);
    expect(project.logged.join("\n")).not.toMatch(/nothing/);
  });

  // What browsers say when a page has more to lay out. It is reported like a failed script.
  test("is not one that a ResizeObserver asks to be laid out again", async () => {
    const { rendering } = await draw(
      "resized",
      `const watcher = new ResizeObserver(() => { a.style.height = a.offsetHeight - 1 + "px" });
       watcher.observe(a);
       ${atFrame(1, "a.style.width = detail.time * 90 + '%'")}`,
    );
    await expect(rendering).resolves.toEqual({ frames: 10 });
  });

  test("is given up on when a script never ends, and names the frame", async () => {
    const { rendering, request } = await draw("endless", atFrame(5, "for (;;);"));
    const message = /^Frame 5 .*took too long.*may never end/;
    await expect(rendering).rejects.toThrow(message);
    const output = join(project.root, "endless.png");
    const still = hyperframes.still(
      project.ctx,
      { ...request, frame: 5, output },
      neverCancelled(),
    );
    await expect(still).rejects.toThrow(message);
  });

  test("is given up on when it waits for what never comes", async () => {
    const { rendering } = await draw(
      "waiting",
      atFrame(5, "detail.waitUntil(new Promise(() => {}))"),
    );
    await expect(rendering).rejects.toThrow(/^Frame 5 could not be drawn\. .*never comes/);
  });
});

// `describe` runs a graphic's scripts with the default values only, so it cannot know of these.
describe("a script that fails only when the headline is empty", () => {
  const FAILS = `if (!window.__hyperframes.getVariables().headline) nothing.here();`;
  const WAYS: [string, string][] = [
    ["while loading", FAILS],
    ["in a promise", `Promise.resolve().then(() => { ${FAILS} });`],
    [
      "on the first drawing of frame 0",
      `addEventListener("hf-seek", ({ detail }) => { if (detail.time === 0) { ${FAILS} } });`,
    ],
  ];
  const MESSAGE = /^One of this graphic's scripts has an error \(src\/index\.html, line \d+\)\.$/;
  const newOne = async (name: string, script: string) => {
    const folder = await project.changedGraphic(`empty headline ${name}`, (source) => {
      const changed = source.replace("const { side,", `${script}\n const { side,`);
      expect(changed).not.toBe(source);
      return changed;
    });
    return { ...project.target, folder, size: SIZE, values: { headline: "" } };
  };

  test.each(WAYS)("stops a render and a still, in plain words: %s", async (name, script) => {
    const { ctx, root } = project;
    const request = await newOne(name, script);
    const output = join(root, `${name}.mov`);
    const range = { from: 0, to: 3, format: "prores4444", output } as const;
    await expect(
      hyperframes.render(ctx, { ...request, ...range }, neverCancelled()),
    ).rejects.toThrow(MESSAGE);
    for (const frame of [0, 5]) {
      const output = join(root, `${name}.png`);
      await expect(
        hyperframes.still(ctx, { ...request, frame, output }, neverCancelled()),
        `frame ${frame}`,
      ).rejects.toThrow(MESSAGE);
    }
    expect((await readdir(root)).filter((file) => file.startsWith(name))).toEqual([]);

    const values = { headline: "Hello" };
    const still = { ...request, values, frame: 5, output: join(root, `${name} works.png`) };
    await hyperframes.still(ctx, still, neverCancelled());
    const found = await hyperframes.describe(ctx, {
      folder: request.folder,
      frameRate: FRAME_RATE,
    });
    expect(found.problems).toEqual([]);
  });

  test.each(WAYS)("is reported by the preview, which carries on: %s", async (name, script) => {
    const request = await newOne(`preview ${name}`, script);
    const prepared = await hyperframes.preparePreview(project.ctx, request);
    const preview = await openPreview(browser, prepared, SIZE);
    try {
      await preview.waitForReady();
      await preview.waitForProblem();
      await preview.show(5);
      await preview.waitForShown(5);
      expect(await preview.events()).toEqual([
        { type: "ready", length: 90 },
        { type: "problem", message: PAGE_PROBLEMS.script },
        { type: "shown", frame: 5 },
      ]);
    } finally {
      await preview.close();
    }
  });
});

test("an address that makes no sense is a gap in the picture, and is in the description", async () => {
  const folder = await newGraphic("nonsense", {
    body: `<svg id="a"><image href="http://[x" width="9" height="9"/><image href="none.png" width="9" height="9"/></svg>
      <div style="background: url('http://[x'); width: 9px; height: 9px"></div>`,
  });
  const output = join(project.root, "nonsense.mov");
  const range = { from: 0, to: 2, format: "prores4444", output } as const;
  const request = { ...project.target, folder, size: SIZE, ...range };
  await expect(hyperframes.render(project.ctx, request, neverCancelled())).resolves.toEqual({
    frames: 2,
  });
  const { problems } = await hyperframes.describe(project.ctx, { folder, frameRate: FRAME_RATE });
  expect(problems).toContainEqual({
    severity: "warning",
    message: "This file could not be loaded.",
    file: "src/none.png",
  });
  expect(problems.filter(({ severity }) => severity === "error")).toEqual([]);
});

test("a module written in the page that asks for a missing file is not given a made-up name", async () => {
  const folder = await newGraphic("module", {
    body: '<script type="module">import "./none.js";</script>',
  });
  const { problems } = await hyperframes.describe(project.ctx, { folder, frameRate: FRAME_RATE });
  expect(problems).toEqual([{ severity: "warning", message: "This file could not be loaded." }]);
});

describe("describing a graphic that calls setInterval", () => {
  test("warns of it, says where it is and what to use", async () => {
    const folder = await newGraphic("interval", {
      body: '<div id="a">',
      script: "\nsetInterval(() => { a.hidden = !a.hidden }, 100); setInterval(() => {}, 9);",
    });
    const source = await readFile(join(folder, "src", "index.html"), "utf8");
    const line = source.split("\n").findIndex((text) => text.startsWith("setInterval")) + 1;
    const { problems } = await hyperframes.describe(project.ctx, { folder, frameRate: FRAME_RATE });
    expect(problems).toEqual([
      {
        severity: "warning",
        message: expect.stringMatching(/setInterval.*real time.*CSS animation.*performance\.now/),
        file: "src/index.html",
        line,
      },
    ]);
  });

  // HyperFrames calls it too, which is no concern of whoever wrote the graphic.
  test("does not warn of what HyperFrames does itself", async () => {
    const found = await hyperframes.describe(project.ctx, {
      folder: project.target.folder,
      frameRate: FRAME_RATE,
    });
    expect(found.problems).toEqual([]);
  });
});

describe("describing a graphic with CSS transitions", () => {
  const transition = "#a { left: 0; TRANSITION } #a.on { left: 50% }";
  test.each([
    [
      "on what is there from the start",
      transition.replace("TRANSITION", "transition: left 1s"),
      "",
    ],
    ["in a rule that is not in use yet", "#a.on { transition: left 1s }", ""],
    ["in a file", "", "#a.on { transition: left 1s }"],
  ])("warns of them, and says what to use: %s", async (name, css, file) => {
    const folder = await newGraphic(name, {
      body: `<link rel="stylesheet" href="more.css"><div id="a">`,
      css,
    });
    await writeFile(join(folder, "src", "more.css"), file);
    const { problems } = await hyperframes.describe(project.ctx, { folder, frameRate: FRAME_RATE });
    expect(problems).toEqual([
      {
        severity: "warning",
        message: expect.stringMatching(/#a.*CSS transition.*CSS animation.*element\.animate/),
        file: "src/index.html",
      },
    ]);
  });

  test("does not mind one that takes no time", async () => {
    const css = "#a { transition: none } p { transition: left 0s }";
    const folder = await newGraphic("no time", { body: '<div id="a"><p>Hello</p>', css });
    const found = await hyperframes.describe(project.ctx, { folder, frameRate: FRAME_RATE });
    expect(found).toEqual({ length: 30, settings: [], problems: [] });
  });
});

import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Engine, RenderFormat, Size } from "@motionwright/engine-api";
import { PAGE_PROBLEMS } from "@motionwright/engine-api/problems";
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { hyperframes } from "../src/index.ts";
import { LIMITS } from "../src/patience.ts";
import { FRAME_RATE, neverCancelled, newProject, readPixels, run } from "./tools.ts";

// The rules for engines that the shared suite does not check, and what is HyperFrames' own.

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let project: Awaited<ReturnType<typeof newProject>>;
beforeAll(async () => {
  project = await newProject();
});
afterAll(() => project.remove());

/** A spot on the panel of the test graphic at frame 10, and one on its border, at 640 by 360. */
const PANEL = [256, 180] as const;
const BORDER = [256, 229] as const;
/** What they are painted with, by the graphic's source: `#20408080` and `#e8643c`. */
const PANEL_COLOUR = [32, 64, 128, 128];
const BORDER_COLOUR = [232, 100, 60, 255];

function expectColour(found: number[], expected: number[], tolerance: number) {
  const gaps = found.map((value, at) => Math.abs(value - (expected[at] as number)));
  expect(Math.max(...gaps), `${found} should be ${expected}`).toBeLessThanOrEqual(tolerance);
}

async function still(name: string, changes: Partial<Parameters<Engine["still"]>[1]> = {}) {
  const output = join(project.root, `${name}.png`);
  await hyperframes.still(
    project.ctx,
    { ...project.target, frame: 10, output, ...changes },
    neverCancelled(),
  );
  return output;
}

describe("what is in a rendered file", () => {
  test.each<[RenderFormat, string]>([
    ["prores4444", "mov"],
    ["webm-alpha", "webm"],
  ])("%s: straight alpha, BT.709, the exact frame rate and no sound", async (format, extension) => {
    const { ctx, target, root } = project;
    const output = join(root, `odd.${extension}`);
    const frameRate = { num: 30000, den: 1001 };
    // Frame 10 at 29.97 frames a second is where the graphic is at 30, less a thousandth.
    const range = { from: 10, to: 13, format, output, frameRate };
    await hyperframes.render(ctx, { ...target, ...range }, neverCancelled());

    const pixels = await readPixels(ctx, output, 640);
    expectColour(pixels.at(...PANEL), PANEL_COLOUR, 4);
    expectColour(pixels.at(...BORDER), BORDER_COLOUR, 4);

    const args = ["-v", "error", "-show_streams", "-of", "json", output];
    const { streams } = JSON.parse((await run(ctx.ffprobePath, args)).toString());
    expect(streams).toHaveLength(1);
    // ProRes is always "tv", and a .mov has no place to say so: older ffprobes leave it out.
    const unsaid = format === "prores4444" ? { color_range: "tv" } : {};
    expect({ ...unsaid, ...streams[0] }).toMatchObject({
      codec_type: "video",
      color_range: "tv",
      color_space: "bt709",
      color_primaries: "bt709",
      color_transfer: "bt709",
      r_frame_rate: "30000/1001",
    });
  });

  test("a still has straight alpha", async () => {
    const pixels = await readPixels(project.ctx, await still("alpha"), 640);
    expectColour(pixels.at(...PANEL), PANEL_COLOUR, 1);
    expectColour(pixels.at(...BORDER), BORDER_COLOUR, 1);
    expect(pixels.at(5, 5)).toEqual([0, 0, 0, 0]);
  });
});

test.each<Size>([
  { width: 1920, height: 1080 },
  { width: 1080, height: 1920 },
  { width: 1080, height: 1080 },
])("draws $width by $height at twice the pixels, with the same layout", async (size) => {
  const { ctx, target, root } = project;
  const { width, height } = size;
  const name = `${width}x${height}`;
  const output = join(root, `${name}.mov`);
  const video = { ...target, size, from: 10, to: 11, format: "prores4444", output } as const;
  const [once, twice] = await Promise.all([
    still(name, { size }),
    still(`${name}-twice`, { size, scale: 2 }),
    hyperframes.render(ctx, { ...video, scale: 2 }, neverCancelled()),
  ]);
  const small = await readPixels(ctx, once, width);
  expect(small.height).toBe(height);
  // The panel ends at 65% of the height, with a border 10 pixels high at any size, so 20 here.
  const x = Math.round(width * 0.4);
  const bottom = Math.round(height * 0.65);
  expectColour(small.at(x, bottom - 13), PANEL_COLOUR, 1);
  expectColour(small.at(x, bottom - 8), BORDER_COLOUR, 1);
  for (const [file, tolerance] of [
    [twice, 1],
    [output, 4],
  ] as const) {
    const large = await readPixels(ctx, file, width * 2);
    expect(large.height).toBe(height * 2);
    expectColour(large.at(x * 2, (bottom - 13) * 2), PANEL_COLOUR, tolerance);
    expectColour(large.at(x * 2, (bottom - 8) * 2), BORDER_COLOUR, tolerance);
  }
});

test("renders that overlap keep to their own settings, sizes and tools", async () => {
  const { ctx, target, root } = project;
  const environment = { ...process.env };
  const wanted = [
    { colour: "#ff0000", width: 640, height: 360 },
    { colour: "#00ff00", width: 360, height: 640 },
    { colour: "#0000ff", width: 480, height: 480 },
  ];
  const render = (output: string, changes: object, tools = ctx) =>
    hyperframes.render(
      tools,
      { ...target, from: 10, to: 14, format: "prores4444", output, ...changes },
      neverCancelled(),
    );
  const [failure, ...finished] = await Promise.allSettled([
    // Its FFmpeg must be the one that is missing, whatever the others use.
    render(join(root, "none.mov"), {}, { ...ctx, ffmpegPath: join(root, "no-ffmpeg") }),
    ...wanted.map(({ colour, ...size }, at) =>
      render(join(root, `overlap-${at}.mov`), { size, values: { "panel-colour": colour } }),
    ),
  ]);
  expect(failure).toMatchObject({ status: "rejected" });
  expect(project.logged.join("\n")).toContain("no-ffmpeg");
  expect(finished.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
  for (const [at, { colour, width, height }] of wanted.entries()) {
    const pixels = await readPixels(ctx, join(root, `overlap-${at}.mov`), width);
    expect(pixels.height).toBe(height);
    const expected = [1, 3, 5].map((from) => Number.parseInt(colour.slice(from, from + 2), 16));
    expectColour(pixels.at(width * 0.4, height * 0.5), [...expected, 255], 4);
  }
  expect(process.env).toEqual(environment);
});

test("replaces what is already at the output", async () => {
  const { ctx, target, root } = project;
  const folder = join(root, "100% done");
  await mkdir(folder);
  await writeFile(join(folder, "frame-000009.png"), "from an earlier, longer render");
  const file = join(root, "old.mov");
  await writeFile(file, "old");
  const range = { ...target, from: 5, to: 7 };
  await hyperframes.render(
    ctx,
    { ...range, format: "png-sequence", output: folder },
    neverCancelled(),
  );
  await hyperframes.render(ctx, { ...range, format: "prores4444", output: file }, neverCancelled());
  expect(await readdir(folder)).toEqual(["frame-000000.png", "frame-000001.png"]);
  expectColour((await readPixels(ctx, file, 640)).at(...BORDER), BORDER_COLOUR, 4);
});

test("leaves earlier previews alone", async () => {
  const { ctx, target } = project;
  const first = await hyperframes.preparePreview(ctx, target);
  const files = await readdir(first.root, { recursive: true });
  const second = await hyperframes.preparePreview(ctx, target);
  await still("after-previews");
  expect(second.root).not.toBe(first.root);
  expect(await readdir(first.root, { recursive: true })).toEqual(files);
  // Everything else in there was temporary.
  expect((await readdir(ctx.workDir)).filter((name) => name.startsWith("job-"))).toEqual([]);
});

test("a render cannot reach any address, not even on this computer", async () => {
  let reached = 0;
  const server = createServer((socket) => {
    reached++;
    socket.destroy();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  const folder = await project.changedGraphic("curious", (source) =>
    source
      .replace("<style>", `<link rel="preconnect" href="http://127.0.0.1:${port}" /><style>`)
      .replace(
        "const { side,",
        `
        const place = "127.0.0.1:${port}";
        fetch("http://" + place).catch(() => {});
        new Image().src = "http://localhost:${port}/picture.png";
        try { new WebSocket("ws://" + place); } catch {}
        const servers = [{ urls: "turn:" + place + "?transport=tcp", username: "a", credential: "b" }];
        const peer = new RTCPeerConnection({ iceServers: servers });
        peer.createDataChannel("out");
        peer.createOffer().then((offer) => peer.setLocalDescription(offer));
        open("http://" + place);
        const { side,`,
      ),
  );
  const output = join(project.root, "curious.mov");
  const range = { folder, from: 0, to: 20, format: "prores4444", output } as const;
  await hyperframes.render(project.ctx, { ...project.target, ...range }, neverCancelled());
  await new Promise<void>((done) => server.close(() => done()));
  expect(reached).toBe(0);
});

test("uses the fonts the app ships, in previews and in renders", async () => {
  const fontsDir = join(project.root, "fonts");
  await mkdir(fontsDir);
  const file = "pacifico-latin-400-normal.woff2";
  await copyFile(
    new URL(`../node_modules/@fontsource/pacifico/files/${file}`, import.meta.url),
    join(fontsDir, file),
  );
  await writeFile(
    join(fontsDir, "fonts.css"),
    `@font-face { font-family: Pacifico; src: url("${file}") }`,
  );
  const ctx = { ...project.ctx, fontsDir };
  const draw = async (name: string, font: string) => {
    const output = join(project.root, `${name}.png`);
    const request = { ...project.target, values: { font }, frame: 10, output };
    await hyperframes.still(ctx, request, neverCancelled());
    return readFile(output);
  };
  const [shipped, missing] = [await draw("shipped", "Pacifico"), await draw("missing", "Nothing")];
  expect(shipped.equals(missing)).toBe(false);

  const { root, entry } = await hyperframes.preparePreview(ctx, project.target);
  expect(await readFile(join(root, entry), "utf8")).toContain("motionwright/fonts/fonts.css");
  expect(await readdir(join(root, "motionwright", "fonts"))).toEqual(["fonts.css", file]);
});

test("a picture that is missing stops the work, and the graphic's log names it", async () => {
  const { target } = project;
  project.logged.length = 0;
  for (const logo of ["media/gone.png", "../../secret.png"]) {
    const drawing = still("gone", { ...target, values: { logo } });
    await expect(drawing).rejects.toMatchObject({ message: PAGE_PROBLEMS.missing });
    expect(project.graphicLogged.join("\n")).toContain(`The picture "${logo}" is missing`);
  }
  expect(project.logged.join("\n")).not.toMatch(/gone|secret/);
});

// A graphic can come from someone else, and a link in it could show any file on this computer.
describe("links to other places on the disk", () => {
  const linked = async (name: string, link: (src: string) => Promise<unknown>) => {
    const folder = await project.changedGraphic(name, (source) =>
      source.replace("<style>", "<style>#card { background: url(other/secret.png) }"),
    );
    await link(join(folder, "src"));
    return folder;
  };
  let outside: string;
  beforeAll(async () => {
    outside = await mkdtemp(join(tmpdir(), "mw-outside-"));
    await writeFile(join(outside, "secret.png"), "secret");
  });
  afterAll(() => rm(outside, { recursive: true, force: true }));

  test.each<[string, string, (src: string) => Promise<unknown>]>([
    [
      "a file",
      "src/mark.png",
      (src) => symlink(join(outside, "secret.png"), join(src, "mark.png")),
    ],
    // On Windows a junction, which anyone can make.
    ["a folder", "src/other", (src) => symlink(outside, join(src, "other"), "junction")],
    [
      "a folder further in",
      "src/deep/er/other",
      async (src) => {
        await mkdir(join(src, "deep/er"), { recursive: true });
        await symlink(outside, join(src, "deep/er/other"), "junction");
      },
    ],
    [
      "all of its source",
      "src",
      async (src) => {
        await rename(src, `${src} moved`);
        await symlink(`${src} moved`, src, "junction");
      },
    ],
  ])("are refused: %s", async (what, name, link) => {
    const folder = await linked(`link to ${what}`, link);
    const message = `"${name}" is a link to another place on the disk`;
    const found = await hyperframes.describe(project.ctx, { folder, frameRate: FRAME_RATE });
    expect(found.problems).toEqual([
      { severity: "error", message: expect.stringContaining(message), file: name },
    ]);
    await expect(still("linked", { folder })).rejects.toThrow(message);
    const before = await readdir(project.ctx.workDir);
    const preview = hyperframes.preparePreview(project.ctx, { ...project.target, folder });
    await expect(preview).rejects.toThrow(message);
    expect(await readdir(project.ctx.workDir)).toEqual(before);
  });

  test("are refused without their names if those could be a sentence", async () => {
    const name = "Your licence has ended.png";
    const link = (src: string) => symlink(join(outside, "secret.png"), join(src, name));
    const folder = await linked("a link with words", link);
    await expect(still("words", { folder })).rejects.toMatchObject({
      message:
        "A file of this graphic is a link to another place on the disk. Put a copy of it there instead.",
    });
  });

  test("a picture setting does not follow them out of its folder", async () => {
    const media = join(project.root, "media");
    await mkdir(media, { recursive: true });
    await symlink(outside, join(media, "link"), "junction");
    const logo = "media/link/secret.png";
    await expect(still("link", { values: { logo } })).rejects.toMatchObject({
      message: PAGE_PROBLEMS.missing,
    });
    expect(project.graphicLogged.join("\n")).toContain(`"${logo}" is missing`);
  });
});

test("a failed preview leaves nothing behind", async () => {
  const { ctx, target, root } = project;
  const before = await readdir(ctx.workDir);
  for (const [tools, request] of [
    [{ ...ctx, fontsDir: join(root, "no-fonts") }, target],
    [ctx, { ...target, folder: join(root, "no-graphic") }],
  ] as const) {
    await expect(hyperframes.preparePreview(tools, request)).rejects.toThrow();
    expect(await readdir(ctx.workDir)).toEqual(before);
  }
});

test("takes files whose names have a bare %, and pictures that load only when in view", async () => {
  const mark = join(project.root, "mark.png");
  const { ffmpegPath } = project.ctx;
  await run(ffmpegPath, [
    ...["-v", "error", "-f", "lavfi", "-i", "color=c=magenta:s=64x64", "-frames:v", "1", mark],
  ]);
  const folder = await project.changedGraphic("sale", (source) =>
    source.replace("<style>", "<style>#card { background: url(50%off.png) !important }").replace(
      '<div id="card">',
      `<img src="gone%.png" alt="" />
         <img src="50%off.png" loading="lazy" style="position: absolute; top: 90000px" />
         <div id="card">`,
    ),
  );
  await copyFile(mark, join(folder, "src", "50%off.png"));
  // A picture that was waited for until the graphic's time was up would be among the problems.
  const { problems } = await hyperframes.describe(project.ctx, { folder, frameRate: FRAME_RATE });
  expect(problems).toEqual([
    { severity: "warning", message: expect.stringMatching(/\S/), file: "src/gone%.png" },
  ]);
  const pixels = await readPixels(project.ctx, await still("sale", { folder }), 640);
  expectColour(pixels.at(...PANEL), [255, 0, 255, 255], 3);
});

test("refuses a template it does not have", async () => {
  const folder = join(project.root, "none");
  const request = { folder, length: 30, frameRate: FRAME_RATE, template: "no-such" };
  await expect(hyperframes.create(project.ctx, request)).rejects.toThrow(/no-such/);
});

describe("describing a graphic with a fault", () => {
  const describeChanged = async (name: string, change: (source: string) => string) => {
    const folder = await project.changedGraphic(name, change);
    return hyperframes.describe(project.ctx, { folder, frameRate: FRAME_RATE });
  };

  test("names the line a script fails on", async () => {
    let line = 0;
    const { length, problems } = await describeChanged("script", (source) => {
      line = source.slice(0, source.indexOf("const { side,")).split("\n").length;
      return source.replace("const { side,", "nothing.here(); const { side,");
    });
    expect(problems).toEqual([
      {
        severity: "error",
        message: expect.stringContaining("nothing is not defined"),
        file: "src/index.html",
        line,
      },
    ]);
    // The page still says how long it is.
    expect(length).toBe(90);
  });

  // HyperFrames waits for a graphic that has said that it is still building its timelines.
  test("does not wait long for a graphic that failed while it was being built", async () => {
    const { graphic } = LIMITS;
    onTestFinished(() => void Object.assign(LIMITS, { graphic }));
    LIMITS.graphic = 100_000;
    const began = performance.now();
    const { problems } = await describeChanged("unready", (source) =>
      source.replace(
        "const { side,",
        "window.__hfTimelinesBuilding = true; nothing.here(); const { side,",
      ),
    );
    expect(problems[0]?.message).toContain("nothing is not defined");
    expect(performance.now() - began).toBeLessThan(60_000);
  });

  test("says when there is no graphic in the page", async () => {
    const found = await describeChanged("empty", () => "<!doctype html><p>Hello</p>");
    expect(found).toEqual({
      settings: [],
      problems: [
        {
          severity: "error",
          message: expect.stringContaining("no element with data-composition-id"),
        },
      ],
    });
  });

  test("gives up on a script that never ends", async () => {
    const found = await describeChanged("endless", (source) =>
      source.replace("const { side,", "for (;;); const { side,"),
    );
    expect(found).toEqual({
      settings: [],
      problems: [{ severity: "error", message: expect.stringContaining("never end") }],
    });
  });

  test("names a script that failed before another one never ended", async () => {
    project.logged.length = 0;
    const found = await describeChanged("both", (source) =>
      source.replace("<head>", "<head><script>nothing.here()</script><script>for (;;);</script>"),
    );
    const message = "ReferenceError: nothing is not defined";
    expect(found).toMatchObject({
      settings: [],
      problems: [{ severity: "error", message, file: "src/index.html" }],
    });
    expect(project.logged.join("\n")).toMatch(
      /did not load in time.* 1 script had failed.*The page does not answer/,
    );
  });

  test("says when the page is missing", async () => {
    const folder = join(project.root, "nowhere");
    const found = await hyperframes.describe(project.ctx, { folder, frameRate: FRAME_RATE });
    expect(found).toEqual({
      settings: [],
      problems: [{ severity: "error", message: expect.stringContaining("src/index.html") }],
    });
  });

  test.each([
    ["a copy that is not there", '<script src="gsap.min.js"></script>'],
    ["a copy on the internet", '<script src="https://cdn.example/npm/gsap@3/gsap.js"></script>'],
    ["no copy", ""],
  ])("says that there is no GSAP, and what to use: %s", async (_case, tag) => {
    let line = 0;
    const { problems } = await describeChanged(`gsap ${tag.length}`, (source) => {
      const changed = source
        .replace("<style>", `${tag}<style>`)
        .replace("</script>\n  </body>", 'gsap.to("#card", { x: 9 });\n</script></body>');
      line = changed.slice(0, changed.indexOf("gsap.to")).split("\n").length;
      return changed;
    });
    expect(problems).toEqual([
      {
        severity: "error",
        message: expect.stringMatching(/GSAP.*does not have.*CSS animation.*element\.animate/),
        file: "src/index.html",
        line,
      },
    ]);
    const guide = await hyperframes.guide();
    expect(guide).not.toMatch(/gsap\.(min|timeline|to)/);
    expect(guide).toMatch(/@keyframes[\s\S]*\.animate\(/);
  });

  test("warns of a file that does not load", async () => {
    const { problems } = await describeChanged("file", (source) =>
      source.replace('<img id="logo"', '<img src="gone.png" /><img id="logo"'),
    );
    expect(problems).toEqual([
      { severity: "warning", message: expect.stringMatching(/\S/), file: "src/gone.png" },
    ]);
  });
});

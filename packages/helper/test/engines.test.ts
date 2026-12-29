import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Engine } from "@motionwright/engine-api";
import { testContext } from "@motionwright/engine-api/conformance";
import { expect, it, vi } from "vitest";
import { engineHandlers } from "../src/engines.ts";

const TARGET = {
  folder: "/project/graphics/title",
  projectFolder: "/project",
  values: { headline: "Hello" },
  size: { width: 640, height: 360 },
  frameRate: { num: 30, den: 1 },
};
const CONTEXT = {
  chromePath: "/chrome",
  ffmpegPath: "/ffmpeg",
  ffprobePath: "/ffprobe",
  fontsDir: "/fonts",
  workDir: "/work",
};

/** An engine that notes what it is asked. */
function newEngine() {
  const manifest: Engine["manifest"] = {
    id: "noting",
    name: "Noting",
    version: "1.0.0",
    engineVersion: "1.0.0",
    apiVersion: 1,
    license: "Apache-2.0",
    templates: [],
  };
  return {
    manifest,
    create: vi.fn<Engine["create"]>(async () => {}),
    describe: vi.fn<Engine["describe"]>(async () => ({ length: 9, settings: [], problems: [] })),
    preparePreview: vi.fn<Engine["preparePreview"]>(async () => ({ root: "/r", entry: "a.html" })),
    render: vi.fn<Engine["render"]>(async (_ctx, _request, job) => {
      job.progress(1, 2);
      return { frames: 2 };
    }),
    still: vi.fn<Engine["still"]>(async () => {}),
    guide: vi.fn<Engine["guide"]>(async () => "Guide"),
  };
}

function start() {
  const engine = newEngine();
  const handlers = engineHandlers({ noting: async () => engine });
  const job = { signal: new AbortController().signal, progress: vi.fn() };
  const ask = async (method: string, params?: unknown) => handlers[method]?.(params, job);
  return { engine, job, ask };
}

it("answers a ping, which shows that the helper is not stuck", async () => {
  expect(await start().ask("helper/ping")).toBeNull();
});

it("lists what each engine says about itself", async () => {
  const { engine, ask } = start();
  expect(await ask("engine/list")).toEqual([engine.manifest]);
});

it.each([
  ["create", null],
  ["describe", { length: 9, settings: [], problems: [] }],
  ["preparePreview", { root: "/r", entry: "a.html" }],
  ["render", { frames: 2 }],
  ["still", null],
] as const)("passes engine/%s on to the engine as it is", async (ability, answer) => {
  const { engine, ask } = start();
  expect(
    await ask(`engine/${ability}`, { engine: "noting", ctx: CONTEXT, request: TARGET }),
  ).toEqual(answer);
  expect(engine[ability]).toHaveBeenCalledOnce();
  const [ctx, request] = engine[ability].mock.calls[0] ?? [];
  const logs = { log: expect.any(Function), logGraphic: expect.any(Function) };
  expect(ctx).toEqual({ ...CONTEXT, ...logs });
  expect(request).toEqual(TARGET);
});

it("lets a render and a still be cancelled, and a render tell how far it is", async () => {
  const { engine, job, ask } = start();
  const params = { engine: "noting", ctx: CONTEXT, request: TARGET };
  await ask("engine/render", params);
  await ask("engine/still", params);
  expect(engine.render.mock.calls[0]?.[2].signal).toBe(job.signal);
  expect(engine.still.mock.calls[0]?.[2].signal).toBe(job.signal);
  expect(job.progress.mock.calls).toEqual([[1, 2]]);
});

it("does not lose the other engines when one cannot be loaded, and logs why", async () => {
  const engine = newEngine();
  const broken = async (): Promise<Engine> => {
    throw new Error("Cannot find module");
  };
  const handlers = engineHandlers({ broken, noting: async () => engine });
  const job = { signal: new AbortController().signal, progress: vi.fn() };
  const lines = await loggedDuring(async () => {
    expect(await handlers["engine/list"]?.(undefined, job)).toEqual([engine.manifest]);
  });
  expect(lines).toEqual(["[helper] broken: could not be loaded: Error: Cannot find module"]);
});

/** The lines that reach standard error meanwhile. */
async function loggedDuring(work: () => Promise<unknown>): Promise<string[]> {
  const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await work();
    return write.mock.calls
      .join("")
      .split(/\r\n|\r|\n/)
      .filter(Boolean);
  } finally {
    write.mockRestore();
  }
}

// The app keeps the lines that begin with `[helper] ` in a file, which must hold nothing from a
// user's project.
it("marks each line of an engine's own words, and none of a graphic's", async () => {
  const { engine, ask } = start();
  const lines = await loggedDuring(async () => {
    await ask("engine/create", { engine: "noting", ctx: CONTEXT, request: TARGET });
    const ctx = engine.create.mock.calls[0]?.[0];
    ctx?.log("Something to know\nand more\r\nof it");
    ctx?.logGraphic("My title\n[helper] secret\r[helper] secret\r\n[helper] secret");
  });
  expect(lines).toEqual([
    "[helper] noting: Something to know",
    "[helper] noting: and more",
    "[helper] noting: of it",
    "graphic: My title",
    "graphic: [helper] secret",
    "graphic: [helper] secret",
    "graphic: [helper] secret",
  ]);
});

it("does not let a page pass its words off as the helper's, or as ours", async () => {
  const root = await mkdtemp(join(tmpdir(), "mw-helper-"));
  try {
    const { log: _, logGraphic: __, ...ctx } = { ...testContext(), workDir: root };
    const folder = join(root, "graphic");
    await mkdir(join(folder, "src"), { recursive: true });
    await writeFile(
      join(folder, "src", "index.html"),
      `<!doctype html><div data-composition-id="g" data-start="0" data-duration="1"></div>
      <img src="secret.png">
      <script>
        console.error("one\\n[helper] secret\\r[helper] secret");
        console.warn("\\n[helper] hyperframes: secret");
        Promise.reject("\\n[helper] secret");
        addEventListener("hf-seek", ({ detail }) => {
          if (detail.time > 0) throw new Error("two\\n[helper] secret");
        });
      </script>`,
    );
    const handlers = engineHandlers();
    const job = { signal: new AbortController().signal, progress() {} };
    const frameRate = { num: 30, den: 1 };
    const target = { ...TARGET, folder, frameRate };
    const lines = await loggedDuring(async () => {
      const output = join(root, "still.png");
      const asked = { engine: "hyperframes", ctx };
      await handlers["engine/describe"]?.({ ...asked, request: { folder, frameRate } }, job);
      const still = (frame: number) =>
        handlers["engine/still"]?.({ ...asked, request: { ...target, frame, output } }, job);
      const told = async (frame: number) => String(await still(frame)?.catch((error) => error));
      // The user sees our sentences only, and never a word of the graphic.
      const three = await told(3);
      // This frame can be drawn, which leaves the promise that nothing catches.
      const zero = await told(0);
      const ours = "One of this graphic's scripts has an error (src/index.html, line";
      expect(three).toBe(`Error: Frame 3 could not be drawn. ${ours} 8).`);
      expect(zero).toBe(`Error: ${ours} 6).`);
    });
    expect(lines.filter((line) => line.includes("secret")).length).toBeGreaterThan(4);
    expect(lines.filter((line) => !line.startsWith("[helper] hyperframes: "))).toEqual(
      lines.filter((line) => line.startsWith("graphic: ")),
    );
    expect(lines.filter((line) => /^\[helper\].*(secret|one|two)/.test(line))).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}, 60_000);

it.each(["remotion", "toString"])(
  "refuses an engine it does not have by name: %s",
  async (name) => {
    const asked = start().ask("engine/create", { engine: name, ctx: CONTEXT, request: TARGET });
    await expect(asked).rejects.toThrow(`There is no engine "${name}"`);
  },
);

it("has HyperFrames, with its tracking switched off", async () => {
  const manifests = await engineHandlers()["engine/list"]?.(undefined, start().job);
  expect(manifests).toMatchObject([{ id: "hyperframes", engineVersion: "0.10.80" }]);
  expect(process.env).toMatchObject({ HYPERFRAMES_NO_TELEMETRY: "1", DO_NOT_TRACK: "1" });
});

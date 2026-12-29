import type { Engine } from "@motionwright/engine-api";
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
  expect(ctx).toEqual({ ...CONTEXT, log: expect.any(Function) });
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

it("logs what an engine says to standard error", async () => {
  const { engine, ask } = start();
  const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await ask("engine/create", { engine: "noting", ctx: CONTEXT, request: TARGET });
    engine.create.mock.calls[0]?.[0].log("Something to know");
    expect(write.mock.calls.flat().join("")).toContain("noting: Something to know");
  } finally {
    write.mockRestore();
  }
});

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

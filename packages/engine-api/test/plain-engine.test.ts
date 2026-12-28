import { existsSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { testContext } from "../src/conformance.js";
import type { EngineContext, RenderRequest } from "../src/index.js";
import { plainEngine } from "./plain-engine/engine.js";

// Faults on the machine rather than in the engine, which the engine tests cannot cause.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const { busy, stuck, onWrite, rm } = vi.hoisted(() => ({
  busy: { on: false },
  stuck: { on: false },
  onWrite: { call: (_path: unknown) => {} },
  rm: vi.fn<typeof import("node:fs/promises").rm>(),
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  rm.mockImplementation(real.rm);
  return {
    ...real,
    rm: (...args: Parameters<typeof rm>) =>
      busy.on
        ? Promise.reject(Object.assign(new Error("the file is busy"), { code: "EBUSY" }))
        : real.rm(...args),
    writeFile: async (...args: Parameters<typeof real.writeFile>) => {
      await real.writeFile(...args);
      onWrite.call(args[0]);
    },
  };
});

vi.mock("puppeteer-core", async (original) => {
  const real = (await original<typeof import("puppeteer-core")>()).default;
  const launch: typeof real.launch = (options) =>
    stuck.on
      ? new Promise((_, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error("Chrome was stopped")));
        })
      : real.launch(options);
  return { default: { launch } };
});

let root: string;
let ctx: EngineContext;
let request: RenderRequest;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "mw-plain-"));
  await mkdir(join(root, "work"));
  ctx = { ...testContext(), workDir: join(root, "work") };
  const folder = join(root, "graphic");
  const frameRate = { num: 30, den: 1 };
  await plainEngine.create(ctx, { folder, length: 30, frameRate });
  request = {
    ...{ folder, projectFolder: root, values: {}, size: { width: 160, height: 90 }, frameRate },
    ...{ from: 0, to: 10, format: "prores4444", output: join(root, "graphic.mov") },
  };
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("a busy file does not hide that the render was cancelled", async () => {
  const cancel = new AbortController();
  busy.on = true;
  try {
    const render = plainEngine.render(ctx, request, {
      signal: cancel.signal,
      progress: () => cancel.abort(),
    });
    await expect(render).rejects.toMatchObject({ name: "RenderCancelled" });
  } finally {
    busy.on = false;
  }
});

test("an FFmpeg that cannot start is an ordinary error", async () => {
  const render = plainEngine.render({ ...ctx, ffmpegPath: join(root, "no-ffmpeg") }, request, {
    signal: new AbortController().signal,
    progress() {},
  });
  // Vitest also fails the run if a rejection goes unhandled along the way.
  await expect(render).rejects.toThrow(/FFmpeg.*no-ffmpeg/);
});

test("a still cancelled as its file is written leaves no file", async () => {
  const cancel = new AbortController();
  const output = join(root, "still.png");
  onWrite.call = (path) => {
    if (path === output) cancel.abort();
  };
  const still = plainEngine.still(ctx, { ...request, frame: 0, output }, { signal: cancel.signal });
  await expect(still).rejects.toMatchObject({ name: "RenderCancelled" });
  expect(cancel.signal.aborted).toBe(true);
  expect(existsSync(output)).toBe(false);
});

test("cancelling does not wait for a Chrome that is slow to start", async () => {
  stuck.on = true;
  try {
    for (const work of [
      (signal: AbortSignal) => plainEngine.render(ctx, request, { signal, progress() {} }),
      (signal: AbortSignal) =>
        plainEngine.still(
          ctx,
          { ...request, frame: 0, output: join(root, "slow.png") },
          { signal },
        ),
    ]) {
      const cancel = new AbortController();
      const outcome = work(cancel.signal).then(
        () => "it carried on to the end",
        (error) => error,
      );
      setTimeout(() => cancel.abort(), 200);
      const late = new Promise((done) => setTimeout(done, 5000, "it was still waiting"));
      expect(await Promise.race([outcome, late])).toMatchObject({ name: "RenderCancelled" });
    }
  } finally {
    stuck.on = false;
  }
});

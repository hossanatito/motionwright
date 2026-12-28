import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { testContext } from "../src/conformance.js";
import type { EngineContext, RenderRequest } from "../src/index.js";
import { plainEngine } from "./plain-engine/engine.js";

// Faults on the machine rather than in the engine, which the engine tests cannot cause.

const { busy, rm } = await vi.hoisted(async () => {
  const { rm } = await import("node:fs/promises");
  return { busy: { on: false }, rm };
});
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  rm: (...args: Parameters<typeof rm>) =>
    busy.on
      ? Promise.reject(Object.assign(new Error("the file is busy"), { code: "EBUSY" }))
      : rm(...args),
}));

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

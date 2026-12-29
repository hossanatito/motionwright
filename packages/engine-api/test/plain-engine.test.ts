import { existsSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "puppeteer-core";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { testContext } from "../src/conformance.js";
import type { EngineContext, RenderRequest } from "../src/index.js";
import { plainEngine } from "./plain-engine/engine.js";

// Faults on the machine rather than in the engine, which the engine tests cannot cause.

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const { busy, chrome, ffmpeg, onWrite, rm, slowWrite } = vi.hoisted(() => ({
  busy: { on: false },
  /**
   * What the next Chrome does not answer, and the last one started. One that ignores `stop` lives on
   * when it is ended, and opens no page. One that ignores `everything` also never says it started.
   */
  chrome: {
    ignores: "" as "" | "start" | "page" | "close" | "stop" | "everything",
    last: undefined as Browser | undefined,
    /** Whether a Chrome has been asked to start. */
    asked: false,
  },
  /** An FFmpeg that is `stuck` never says that it has ended. */
  ffmpeg: { stuck: false },
  onWrite: { call: (_path: unknown) => {} },
  /** A disk that takes a moment to begin writing this file. */
  slowWrite: { path: "", begun: () => {} },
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
      if (args[0] === slowWrite.path) {
        slowWrite.begun();
        await new Promise((done) => setTimeout(done, 500));
      }
      await real.writeFile(...args);
      onWrite.call(args[0]);
    },
  };
});

vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  const spawn = (...args: Parameters<typeof real.spawn>) => {
    const program = real.spawn(...args);
    if (ffmpeg.stuck) {
      const emit = program.emit.bind(program) as (...event: unknown[]) => boolean;
      program.emit = (...event: unknown[]) => event[0] !== "close" && emit(...event);
    }
    return program;
  };
  return { ...real, spawn };
});

vi.mock("puppeteer-core", async (original) => {
  const real = (await original<typeof import("puppeteer-core")>()).default;
  const launch: typeof real.launch = async (options) => {
    chrome.asked = true;
    if (chrome.ignores === "start") {
      return new Promise((_, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("Chrome was stopped")));
      });
    }
    if (chrome.ignores === "everything") return new Promise(() => {});
    const immortal = chrome.ignores === "stop";
    const browser = await real.launch(immortal ? { ...options, signal: undefined } : options);
    if (chrome.ignores === "page" || immortal) browser.newPage = () => new Promise(() => {});
    if (chrome.ignores === "close") {
      const close = browser.close.bind(browser);
      browser.close = () => new Promise((done) => setTimeout(() => done(close()), 60_000));
    }
    chrome.last = browser;
    return browser;
  };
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

afterEach(() => {
  chrome.ignores = "";
  ffmpeg.stuck = false;
  slowWrite.path = "";
});

test("a busy file does not hide that the render was cancelled, or hold it up", async () => {
  const cancel = new AbortController();
  let cancelled = 0;
  busy.on = true;
  try {
    const render = plainEngine.render(ctx, request, {
      signal: cancel.signal,
      progress: () => {
        cancelled = performance.now();
        cancel.abort();
      },
    });
    await expect(render).rejects.toMatchObject({ name: "RenderCancelled" });
    const took = performance.now() - cancelled;
    // Long enough to have tried again, as a file is often free a moment later.
    expect(took).toBeGreaterThan(1000);
    expect(took).toBeLessThan(5000);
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

test("a still cancelled while its file is being written leaves no file, then or later", async () => {
  const cancel = new AbortController();
  const output = join(root, "slow-write.png");
  slowWrite.path = output;
  slowWrite.begun = () => setTimeout(() => cancel.abort(), 100);
  const still = plainEngine.still(ctx, { ...request, frame: 0, output }, { signal: cancel.signal });
  await expect(still).rejects.toMatchObject({ name: "RenderCancelled" });
  await new Promise((done) => setTimeout(done, 1000));
  expect(existsSync(output)).toBe(false);
});

/** Whether the last Chrome started is gone. */
const chromeEnded = () => {
  const program = chrome.last?.process();
  return (program?.exitCode ?? program?.signalCode ?? null) !== null;
};

// `page` is what Puppeteer does when Chrome ends as a page is being opened: it waits 30 seconds.
test.each(["start", "page"] as const)(
  "cancelling does not wait for a Chrome that does not answer: %s",
  async (ignores) => {
    chrome.ignores = ignores;
    for (const work of [
      (signal: AbortSignal) => plainEngine.render(ctx, request, { signal, progress() {} }),
      (signal: AbortSignal) =>
        plainEngine.still(
          ctx,
          { ...request, frame: 0, output: join(root, "slow.png") },
          { signal },
        ),
    ]) {
      chrome.last = undefined;
      const cancel = new AbortController();
      const outcome = work(cancel.signal).then(
        () => "it carried on to the end",
        (error) => error,
      );
      if (ignores === "page") await vi.waitUntil(() => chrome.last, 90_000);
      setTimeout(() => cancel.abort(), 100);
      const late = new Promise((done) => setTimeout(done, 5000, "it was still waiting"));
      const stopped = { name: "RenderCancelled", stopped: true };
      expect(await Promise.race([outcome, late])).toMatchObject(stopped);
      if (ignores === "page") expect(chromeEnded()).toBe(true);
    }
  },
);

// On Windows, Chrome can agree to close and then stay. Puppeteer gives it 5 seconds.
test.each(["finished", "cancelled"])(
  "a render that is %s does not wait for a Chrome that will not close",
  async (how) => {
    chrome.ignores = "close";
    const cancel = new AbortController();
    let lastFrame = 0;
    const rendering = plainEngine.render(ctx, request, {
      signal: cancel.signal,
      progress: () => {
        lastFrame = performance.now();
        if (how === "cancelled") cancel.abort();
      },
    });
    const error = await rendering.then(
      () => undefined,
      (error) => error,
    );
    const took = performance.now() - lastFrame;
    const cancelled = { name: "RenderCancelled", stopped: expect.any(Boolean) };
    if (how === "cancelled") expect(error).toMatchObject(cancelled);
    else expect(error).toBeUndefined();
    // Only a cancel has a limit of its own. The other has room for a computer that stands still.
    expect(took).toBeLessThan(how === "cancelled" ? 5000 : 50_000);
    // An engine that says that all has stopped has to be right.
    if (error?.stopped) expect(chromeEnded()).toBe(true);
    // Otherwise 2 seconds were up first: a busy Windows can take that long to run the program that
    // ends Chrome, and nothing else is heard meanwhile. It must not stay for all that.
    await vi.waitUntil(chromeEnded, 20_000);
  },
);

// The waits must share one limit: if each had its own, together they could pass 5 seconds.
test.each(["stop", "everything"] as const)(
  "cancelling does not wait for programs that will not end, or for busy files: Chrome ignores %s",
  async (ignores) => {
    chrome.ignores = ignores;
    ffmpeg.stuck = true;
    const logged: string[] = [];
    const logging = { ...ctx, log: (line: string) => void logged.push(line) };
    for (const work of [
      (signal: AbortSignal) => plainEngine.render(logging, request, { signal, progress() {} }),
      (signal: AbortSignal) =>
        plainEngine.still(
          logging,
          { ...request, frame: 0, output: join(root, "stuck.png") },
          { signal },
        ),
    ]) {
      chrome.last = undefined;
      chrome.asked = false;
      const cancel = new AbortController();
      const outcome = work(cancel.signal).then(
        () => "it carried on to the end",
        (error) => error,
      );
      try {
        // Cancelled any sooner, the work would end by itself before it needs Chrome.
        await vi.waitUntil(() => (ignores === "stop" ? chrome.last : chrome.asked), 90_000);
        busy.on = true;
        cancel.abort();
        const late = new Promise((done) => setTimeout(done, 4000, "it was still waiting"));
        const running = { name: "RenderCancelled", stopped: false };
        expect(await Promise.race([outcome, late])).toMatchObject(running);
        // What is left behind has to be findable in the log.
        const reason = ignores === "stop" ? "Programs had not ended" : "The work had not stopped";
        expect(logged.splice(0).join("\n")).toContain(reason);
      } finally {
        busy.on = false;
        await (chrome.last as Browser | undefined)?.close();
      }
    }
  },
);

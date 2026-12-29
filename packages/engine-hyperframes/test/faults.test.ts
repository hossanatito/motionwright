import { existsSync } from "node:fs";
import { join } from "node:path";
import type { EngineContext, RenderRequest } from "@motionwright/engine-api";
import type { Browser } from "puppeteer-core";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { hyperframes } from "../src/index.ts";
import { neverCancelled, newProject } from "./tools.ts";

// Faults on the machine rather than in a graphic: programs that do not stop, and busy files. The
// same ones that `packages/engine-api/test/plain-engine.test.ts` tries on the example engine.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const { chrome, disk, ffmpeg } = vi.hoisted(() => ({
  chrome: {
    /**
     * What Chrome does not answer. One that ignores `stop` lives on when it is ended, and opens no
     * page. One that ignores `everything` also never says that it started.
     */
    ignores: "" as "" | "start" | "page" | "close" | "stop" | "everything",
    /** The last one started. */
    last: undefined as Browser | undefined,
    /** Whether one has been asked to start. */
    asked: false,
  },
  /** While `busy`, nothing can be deleted. The file `slow` takes a moment to begin to be written. */
  disk: { busy: false, slow: "", begun: () => {} },
  /** An FFmpeg that is `stuck` never says that it has ended. */
  ffmpeg: { stuck: false },
}));

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    rm: (...args: Parameters<typeof real.rm>) =>
      disk.busy
        ? Promise.reject(Object.assign(new Error("the file is busy"), { code: "EBUSY" }))
        : real.rm(...args),
    writeFile: async (...args: Parameters<typeof real.writeFile>) => {
      if (args[0] === disk.slow) {
        disk.begun();
        await new Promise((done) => setTimeout(done, 500));
      }
      await real.writeFile(...args);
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
      browser.close = () => new Promise((done) => setTimeout(() => done(close()), 8000));
    }
    chrome.last = browser;
    return browser;
  };
  return { default: { launch } };
});

let project: Awaited<ReturnType<typeof newProject>>;
let ctx: EngineContext;
let request: RenderRequest;
/** A render and a still, which must both stop well. */
let works: ((signal: AbortSignal) => Promise<unknown>)[];

beforeAll(async () => {
  project = await newProject();
  ctx = project.ctx;
  const size = { width: 160, height: 90 };
  const output = join(project.root, "graphic.mov");
  request = { ...project.target, size, from: 0, to: 10, format: "prores4444", output };
  const picture = { ...request, frame: 0, output: join(project.root, "graphic.png") };
  works = [
    (signal) => hyperframes.render(ctx, request, { signal, progress() {} }),
    (signal) => hyperframes.still(ctx, picture, { signal }),
  ];
});

afterAll(() => project.remove());

afterEach(() => {
  chrome.ignores = "";
  chrome.last = undefined;
  chrome.asked = false;
  disk.busy = false;
  disk.slow = "";
  ffmpeg.stuck = false;
  project.logged.length = 0;
});

/** How the work ended, or that it had not after `limit` milliseconds. */
function outcome(work: Promise<unknown>, limit: number): Promise<unknown> {
  const ended = work.then(
    () => "it carried on to the end",
    (error) => error,
  );
  const late = new Promise((done) => setTimeout(done, limit, "it was still waiting"));
  return Promise.race([ended, late]);
}

const chromeEnded = () => {
  const program = chrome.last?.process();
  return (program?.exitCode ?? program?.signalCode ?? null) !== null;
};

test("a tool that cannot start is an ordinary error", async () => {
  const missing = join(project.root, "missing");
  for (const tool of ["ffmpegPath", "chromePath"]) {
    const render = hyperframes.render({ ...ctx, [tool]: missing }, request, neverCancelled());
    await expect(render).rejects.toThrow(missing);
    expect(existsSync(request.output)).toBe(false);
  }
});

// `page` is what Puppeteer does when Chrome ends as a page is being opened: it waits 30 seconds.
test.each(["start", "page"] as const)(
  "cancelling does not wait for a Chrome that does not answer: %s",
  async (ignores) => {
    chrome.ignores = ignores;
    for (const work of works) {
      chrome.last = undefined;
      chrome.asked = false;
      const cancel = new AbortController();
      const working = work(cancel.signal);
      await vi.waitUntil(() => (ignores === "page" ? chrome.last : chrome.asked), 30_000);
      cancel.abort();
      expect(await outcome(working, 5000)).toMatchObject({ name: "RenderCancelled" });
      if (ignores === "page") expect(chromeEnded()).toBe(true);
    }
  },
);

test("a Chrome that will not close when asked is ended, and not waited for", async () => {
  chrome.ignores = "close";
  let lastFrame = 0;
  const progress = () => {
    lastFrame = performance.now();
  };
  await hyperframes.render(ctx, request, { ...neverCancelled(), progress });
  expect(performance.now() - lastFrame).toBeLessThan(5000);
  expect(chromeEnded()).toBe(true);
});

// The waits must share one limit: if each had its own, together they could pass 5 seconds.
test.each(["stop", "everything"] as const)(
  "cancelling does not wait for programs that will not end, or for busy files: Chrome ignores %s",
  async (ignores) => {
    chrome.ignores = ignores;
    ffmpeg.stuck = true;
    for (const work of works) {
      chrome.last = undefined;
      chrome.asked = false;
      const cancel = new AbortController();
      const working = work(cancel.signal);
      try {
        // Cancelled any sooner, the work would end by itself before it needs Chrome.
        await vi.waitUntil(() => (ignores === "stop" ? chrome.last : chrome.asked), 30_000);
        disk.busy = true;
        cancel.abort();
        expect(await outcome(working, 4000)).toMatchObject({ name: "RenderCancelled" });
        // What is left behind has to be findable in the log.
        const reason = ignores === "stop" ? "Programs had not ended" : "The work had not stopped";
        expect(project.logged.splice(0).join("\n")).toContain(reason);
      } finally {
        disk.busy = false;
        await (chrome.last as Browser | undefined)?.close();
      }
    }
  },
);

test("a still cancelled while its file is being written leaves no file, then or later", async () => {
  const cancel = new AbortController();
  const output = join(project.root, "slow-write.png");
  disk.slow = output;
  disk.begun = () => setTimeout(() => cancel.abort(), 100);
  const still = hyperframes.still(ctx, { ...request, frame: 0, output }, cancel);
  await expect(still).rejects.toMatchObject({ name: "RenderCancelled" });
  await new Promise((done) => setTimeout(done, 1000));
  expect(existsSync(output)).toBe(false);
});

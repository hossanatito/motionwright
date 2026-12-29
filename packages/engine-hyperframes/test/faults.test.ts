import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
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
  /**
   * While `busy`, nothing can be deleted. The file `slow` takes a moment to begin to be written.
   * One whose name ends in `silent` is never read, and `asked` is told of each before it is read.
   * `full` names what fails for lack of room.
   */
  disk: {
    busy: false,
    slow: "",
    begun: () => {},
    silent: "",
    asked: (_file: string) => {},
    full: "",
  },
  /** An FFmpeg that is `stuck` never says that it has ended. */
  ffmpeg: { stuck: false },
}));

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const makeRoom = (step: string) => {
    if (disk.full !== step) return;
    const message = "ENOSPC: no space left on device";
    throw Object.assign(new Error(message), { code: "ENOSPC" });
  };
  return {
    ...real,
    mkdtemp: async (prefix: string) => {
      makeRoom("mkdtemp");
      return real.mkdtemp(prefix);
    },
    rm: (...args: Parameters<typeof real.rm>) =>
      disk.busy
        ? Promise.reject(Object.assign(new Error("the file is busy"), { code: "EBUSY" }))
        : real.rm(...args),
    writeFile: async (...args: Parameters<typeof real.writeFile>) => {
      makeRoom("writeFile");
      if (args[0] === disk.slow) {
        disk.begun();
        await new Promise((done) => setTimeout(done, 500));
      }
      await real.writeFile(...args);
    },
    readFile: (...args: Parameters<typeof real.readFile>) => {
      disk.asked(String(args[0]));
      return disk.silent && String(args[0]).endsWith(disk.silent)
        ? new Promise(() => {})
        : real.readFile(...args);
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
  disk.silent = "";
  disk.asked = () => {};
  disk.full = "";
  ffmpeg.stuck = false;
  project.logged.length = 0;
  project.graphicLogged.length = 0;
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

test("a tool that cannot start is told in plain words, with the details in the log", async () => {
  const missing = join(project.root, "missing");
  for (const [tool, sentence] of [
    ["ffmpegPath", "The program that writes the video did not start."],
    ["chromePath", "Chrome did not start, so the graphic could not be drawn."],
  ] as const) {
    project.logged.length = 0;
    const render = hyperframes.render({ ...ctx, [tool]: missing }, request, neverCancelled());
    await expect(render).rejects.toThrow(new Error(sentence));
    expect(project.logged.join("\n")).toContain(missing);
    expect(existsSync(request.output)).toBe(false);
  }
});

test("what a tool or the disk complains of goes to the log, and not to the user", async () => {
  const output = join(project.root, "no such folder", "graphic");
  const work = {
    "The video could not be written. Is the disk full, or its folder gone?": () =>
      hyperframes.render(ctx, { ...request, output: `${output}.mov` }, neverCancelled()),
    "The graphic could not be drawn. The log says more.": () =>
      hyperframes.still(ctx, { ...request, frame: 0, output: `${output}.png` }, neverCancelled()),
  };
  for (const [sentence, start] of Object.entries(work)) {
    project.logged.length = 0;
    project.graphicLogged.length = 0;
    await expect(start()).rejects.toThrow(new Error(sentence));
    // Tools quote paths and titles, so what they say is kept apart from the plugin's own words.
    expect(project.graphicLogged.join("\n")).toContain("no such folder");
    expect(project.logged.join("\n")).toMatch(/exit code \d+|ENOENT/);
    expect(project.logged.join("\n")).not.toContain("no such folder");
  }
});

// Node's own words for it would be "ENOSPC: no space left on device, write".
test.each(["writeFile", "mkdtemp"])("a full disk is told in plain words: %s", async (step) => {
  const { folder, frameRate } = request;
  const works = [
    () => hyperframes.describe(ctx, { folder, frameRate }),
    () => hyperframes.preparePreview(ctx, request),
    () => hyperframes.still(ctx, { ...request, frame: 0, output }, neverCancelled()),
  ];
  const output = join(project.root, "full.png");
  // Creating a graphic makes no temporary folder.
  const create = () => hyperframes.create(ctx, { folder: `${folder} 2`, length: 30, frameRate });
  if (step === "writeFile") works.unshift(create);
  disk.full = step;
  for (const work of works) {
    project.logged.length = 0;
    await expect(work()).rejects.toThrow(new Error("The disk is full. Make some room on it."));
    expect(project.logged.join("\n")).toContain("ENOSPC");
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
      const stopped = { name: "RenderCancelled", stopped: true };
      expect(await outcome(working, 5000)).toMatchObject(stopped);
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
        const running = { name: "RenderCancelled", stopped: false };
        expect(await outcome(working, 4000)).toMatchObject(running);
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

const jobFolders = async () =>
  (await readdir(ctx.workDir)).filter((name) => name.startsWith("job-"));

test("work that nobody cancelled waits longer for its files, until somebody does", async () => {
  for (const how of ["finished", "cancelled"]) {
    const cancel = new AbortController();
    let cancelled = 0;
    const progress = (done: number, total: number) => {
      if (done !== total) return;
      disk.busy = true;
      setTimeout(() => {
        disk.busy = how === "cancelled";
      }, 5000);
      if (how === "finished") return;
      setTimeout(() => {
        cancelled = performance.now();
        cancel.abort();
      }, 4000);
    };
    const render = hyperframes.render(ctx, request, { signal: cancel.signal, progress });
    if (how === "finished") {
      await expect(render).resolves.toEqual({ frames: 10 });
      expect(await jobFolders()).toEqual([]);
      expect(project.logged).toEqual([]);
    } else {
      // Its file could not be deleted, so something may still be using it.
      await expect(render).rejects.toMatchObject({ name: "RenderCancelled", stopped: false });
      expect(performance.now() - cancelled).toBeLessThan(4000);
      expect(await jobFolders()).toHaveLength(1);
    }
  }
  // What had to be left goes when the next job comes.
  disk.busy = false;
  await hyperframes.describe(ctx, request);
  await vi.waitFor(async () => expect(await jobFolders()).toEqual([]), 10_000);
});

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

test("a picture that does not come in time stops the work and is named", async () => {
  // Shown for the first time on frame 5, by its own path and by a setting.
  const show = (path: string) => (source: string) =>
    source.replace(' data-var-src="logo"', "").replace(
      "const { side,",
      `addEventListener("hf-seek", ({ detail }) => {
        if (detail.time > 0.15) card.style.background = \`url("${path}")\`;
      });
      const { side,`,
    );
  const logo = "media/slow logo.png";
  await mkdir(join(project.root, "media"));
  await writeFile(join(project.root, logo), "a picture");
  for (const [silent, folder, name] of [
    ["50%.png", await project.changedGraphic("silent", show("50%.png")), "50%.png"],
    ["0.png", await project.changedGraphic("setting", show("motionwright/pictures/0.png")), logo],
  ] as const) {
    await writeFile(join(folder, "src", "50%.png"), "a picture");
    disk.silent = silent;
    const output = join(project.root, "silent.mov");
    const values = { logo };
    const early = { ...request, folder, output, to: 4, values: {} };
    await hyperframes.render(ctx, early, neverCancelled());
    const render = hyperframes.render(ctx, { ...early, to: 10, values }, neverCancelled());
    await expect(render).rejects.toThrow(new RegExp(`picture "${name}" took too long to load`));
    expect(existsSync(output)).toBe(false);
  }
});

test("a file that does not come in time stops the graphic from loading and is named", async () => {
  disk.silent = "slow.png";
  const folder = await project.changedGraphic("never loads", (source) =>
    source.replace('<img id="logo"', '<img src="slow.png" /><img id="logo"'),
  );
  await writeFile(join(folder, "src", "slow.png"), "a picture");
  const found = await hyperframes.describe(ctx, { folder, frameRate: request.frameRate });
  // The log says how far it got, without the names of the graphic's files.
  const log = project.logged.join("\n");
  expect(log).toMatch(/did not load in time/);
  expect(log).toMatch(/The page's own start has run, and it is "interactive"/);
  const count = (what: string) => Number(log.match(new RegExp(`(\\d+) ${what}`))?.[1]);
  expect(count("asked for")).toBeGreaterThan(3);
  expect(count("held")).toBe(count("asked for"));
  expect(count("answered")).toBe(count("held") - 1);
  expect(count("loaded")).toBe(count("answered"));
  expect(log).toMatch(/1 not loaded: Image \(asked for after \d+\.\d s, held\)\./);
  expect(log).toContain("0 held more than once");
  expect(log).toContain("Chrome's network part answers");
  expect(log).toMatch(/This is Chrome\/\d+\.|This is HeadlessChrome\/\d+\./);
  expect(log).not.toContain("slow.png");
  const message = 'The file "slow.png" took too long to load.';
  expect(found).toEqual({ settings: [], problems: [{ severity: "error", message }] });
});

test("a page that gives odd answers does not change what the user is told", async () => {
  disk.silent = "slow.png";
  const odd = `Object.defineProperty(document, "readyState", { get() { const a = {}; a.a = a; return a } })`;
  const folder = await project.changedGraphic("odd", (source) =>
    source.replace("<head>", `<head><script>${odd}</script><img src="slow.png" />`),
  );
  await writeFile(join(folder, "src", "slow.png"), "a picture");
  const found = await hyperframes.describe(ctx, { folder, frameRate: request.frameRate });
  const message = 'The file "slow.png" took too long to load.';
  expect(found).toEqual({ settings: [], problems: [{ severity: "error", message }] });
  expect(project.logged.join("\n")).toContain("The page cannot be asked");
});

// Windows has no signal that makes a program stand still.
test.skipIf(process.platform === "win32")(
  "the log can tell that Chrome's network part stands still",
  async () => {
    const folder = await project.changedGraphic("frozen", (source) =>
      source.replace("<head>", '<head><script src="more.js"></script>'),
    );
    await writeFile(join(folder, "src", "more.js"), "window.more = true;");
    let frozen = 0;
    disk.asked = (file) => {
      if (!file.endsWith("more.js") || frozen) return;
      frozen = networkPartOf(chrome.last);
      process.kill(frozen, "SIGSTOP");
    };
    try {
      const found = await hyperframes.describe(ctx, { folder, frameRate: request.frameRate });
      expect(found.problems).toMatchObject([{ message: expect.stringMatching(/did not finish/) }]);
    } finally {
      try {
        if (frozen) process.kill(frozen, "SIGCONT");
      } catch {
        // It has ended with its Chrome.
      }
    }
    const log = project.logged.join("\n");
    expect(log).toMatch(/Script \(asked for after \d+\.\d s, held, answered\)/);
    expect(log).toContain("Chrome's network part does not answer");
  },
);

/** The id of the program in which this Chrome, and no other, does its loading. */
function networkPartOf(browser: Browser | undefined): number {
  const parent = browser?.process()?.pid;
  const list = execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], { encoding: "utf8" });
  const line = list
    .split("\n")
    .map((text) => text.trim().split(/\s+/))
    .find(([, of, ...args]) => Number(of) === parent && args.join(" ").includes("NetworkService"));
  if (!line) throw new Error("Chrome has no network part");
  return Number(line[0]);
}

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { EngineContext, RenderRequest } from "@motionwright/engine-api";
import { launchChrome, openPreview } from "@motionwright/engine-api/conformance";
import type { Browser } from "puppeteer-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { hyperframes } from "../src/index.ts";
import { Loading } from "../src/loading.ts";
import { LIMITS, Patience, type Waiting } from "../src/patience.ts";
import { neverCancelled, newProject, readPixels, run } from "./tools.ts";

// Faults on the machine rather than in a graphic: programs that do not stop, and busy files. The
// same ones that `packages/engine-api/test/plain-engine.test.ts` tries on the example engine.

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const TOO_BUSY =
  /^The computer was too busy to load the graphic in time\. The graphic itself is probably all right\./;
const ENDLESS = "The graphic did not finish loading. One of its scripts may never end.";
/** What the limits are when a test does not make them shorter. */
const REAL_LIMITS = { ...LIMITS };
/** A graphic has only so long in some tests, which is less than something `LATE` takes to come. */
const SHORT = 5000;
const LATE = 8000;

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
    /** Whether it cannot tell how much of the processor its programs use. */
    cannotMeasure: false,
    /** Is waited for before each picture of a page. */
    beforePicture: async () => {},
    /** The ids of the programs that draw, if a test makes them up. */
    painters: undefined as (() => number[]) | undefined,
  },
  /**
   * While `busy`, nothing can be deleted. The file `slow` takes a moment to begin to be written.
   * One whose name ends in `silent` is not read once Chrome runs, or only `late` milliseconds later
   * if that is not 0. `held` is called as that begins and `given` as it ends, and `asked` is told of
   * each file before it is read.
   * `full` names what fails for lack of room.
   */
  disk: {
    busy: false,
    slow: "",
    begun: () => {},
    silent: "",
    late: 0,
    held: () => {},
    given: () => {},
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
    readFile: async (...args: Parameters<typeof real.readFile>) => {
      disk.asked(String(args[0]));
      if (chrome.last && disk.silent && String(args[0]).endsWith(disk.silent)) {
        disk.held();
        await new Promise((done) => disk.late && setTimeout(done, disk.late));
        disk.given();
      }
      return real.readFile(...args);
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
    const newPage = browser.newPage.bind(browser);
    browser.newPage = async () => {
      const page = await newPage();
      const screenshot = page.screenshot.bind(page) as (options: unknown) => Promise<never>;
      page.screenshot = async (options: unknown) => {
        await chrome.beforePicture();
        return screenshot(options);
      };
      return page;
    };
    if (chrome.ignores === "page" || immortal) browser.newPage = () => new Promise(() => {});
    if (chrome.ignores === "close") {
      const close = browser.close.bind(browser);
      browser.close = () => new Promise((done) => setTimeout(() => done(close()), 60_000));
    }
    if (chrome.cannotMeasure) {
      const send = async () => ({ processInfo: [{ type: "renderer", id: 1 }] });
      browser.target = () => ({ createCDPSession: async () => ({ send }) }) as never;
    }
    const { painters } = chrome;
    if (painters) {
      const target = browser.target();
      const createCDPSession = async () => {
        const session = await target.createCDPSession();
        const send = async () => {
          const { processInfo } = await session.send("SystemInfo.getProcessInfo");
          const others = processInfo.filter(({ type }) => type !== "GPU");
          const madeUp = painters().map((id) => ({ type: "GPU", id, cpuTime: 1 }));
          return { processInfo: [...others, ...madeUp] };
        };
        return { send };
      };
      browser.target = () => ({ createCDPSession }) as never;
    }
    chrome.last = browser;
    return browser;
  };
  return { default: { launch } };
});

// A test makes a limit shorter only once it has come to the point that it is about. A computer that is
// slow to start Chrome or to open the page would otherwise use up the time before that.

/**
 * What the plugin waits for now. `began` is when that began, and `counted` when it last began to count
 * the computer's time: for the loading, and again for each frame.
 */
const step: { patience?: Patience; began: number; counted: number } = { began: 0, counted: 0 };
/** Is told of each thing that the plugin begins to wait for. */
let onStep = (_during: string) => {};
const { wait, restart } = Patience.prototype;
Patience.prototype.restart = function (this: Patience, doing) {
  step.counted = performance.now();
  restart.call(this, doing);
};
Patience.prototype.wait = function <T>(this: Patience, work: Promise<T>, waiting: Waiting) {
  step.began = performance.now();
  if (step.patience !== this) step.counted = step.began;
  step.patience = this;
  onStep(waiting.during);
  return wait.call(this, work, waiting) as Promise<T>;
};

/** Gives the computer `LATE` from now on, whatever it has used before. */
function hurryComputer(): void {
  LIMITS.computer = performance.now() - step.counted + LATE;
}

/** Gives the graphic so long from now on for what it does now, whatever it has used before. */
function hurryGraphic(time = SHORT): void {
  LIMITS.graphic = performance.now() - step.began + time;
}

const restoreLimits = () => void Object.assign(LIMITS, REAL_LIMITS);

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

beforeEach(() => {
  // What comes late must not count as the graphic's time, and what never comes as the computer's.
  disk.held = () => (disk.late ? hurryGraphic() : hurryComputer());
  disk.given = restoreLimits;
});

afterEach(() => {
  chrome.ignores = "";
  chrome.last = undefined;
  chrome.asked = false;
  chrome.cannotMeasure = false;
  chrome.beforePicture = async () => {};
  chrome.painters = undefined;
  disk.busy = false;
  disk.slow = "";
  disk.silent = "";
  disk.late = 0;
  restoreLimits();
  onStep = () => {};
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
      await vi.waitUntil(() => (ignores === "page" ? chrome.last : chrome.asked), 90_000);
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
  // Less than Chrome takes to close, with room for a computer that stands still for a while.
  expect(performance.now() - lastFrame).toBeLessThan(50_000);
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
        await vi.waitUntil(() => (ignores === "stop" ? chrome.last : chrome.asked), 90_000);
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
  await vi.waitFor(async () => expect(await jobFolders()).toEqual([]), 60_000);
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

test("a frame waits for a picture that comes late, and not for one that never comes", async () => {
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
  for (const [silent, folder] of [
    ["50%.png", await project.changedGraphic("silent", show("50%.png"))],
    ["0.png", await project.changedGraphic("setting", show("motionwright/pictures/0.png"))],
  ] as const) {
    await writeFile(join(folder, "src", "50%.png"), "a picture");
    disk.silent = silent;
    const output = join(project.root, "silent.mov");
    const values = { logo };
    const whole = { ...request, folder, output, values };
    restoreLimits();
    disk.late = LATE;
    const late = hyperframes.render(ctx, whole, neverCancelled());
    await expect(late).resolves.toEqual({ frames: 10 });

    disk.late = 0;
    const never = hyperframes.render(ctx, whole, neverCancelled());
    await expect(never).rejects.toThrow(/^The computer was too busy to draw the graphic in time\./);
    expect(existsSync(output)).toBe(false);
    expect(project.logged.join("\n")).toContain("while drawing a frame");
    expect(project.graphicLogged.join("\n")).toContain(silent);
  }
});

test("the log says how far a graphic got when one of its files never comes", async () => {
  disk.silent = "slow.png";
  // Only once the page has read all the rest, as the log tells of that too.
  let hasRead: Promise<void> | undefined;
  const read = async () => {
    const isRead = async () => {
      const pages = (await chrome.last?.pages()) ?? [];
      const page = pages.find((page) => page.url().includes("graphic."));
      return (await page?.evaluate("document.readyState")) === "interactive";
    };
    await vi.waitUntil(isRead, { timeout: 60_000, interval: 200 });
    hurryComputer();
  };
  disk.held = () => {
    hasRead = read();
  };
  const folder = await project.changedGraphic("never loads", (source) =>
    source.replace('<img id="logo"', '<img src="slow.png" /><img id="logo"'),
  );
  await writeFile(join(folder, "src", "slow.png"), "a picture");
  const describing = hyperframes.describe(ctx, { folder, frameRate: request.frameRate });
  await expect(describing).rejects.toThrow(TOO_BUSY);
  await hasRead;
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
  const used = log.match(/after 0\.\d s of its own time and (\d+\.\d) s of the computer's/)?.[1];
  // It gives up as soon as the limit is over, give or take a moment.
  const over = Number(used) - LIMITS.computer / 1000;
  expect(over).toBeGreaterThan(-0.1);
  expect(over).toBeLessThan(2);
  expect(log).toMatch(/The page was asked for after \d+\.\d s/);
  expect(log).not.toContain("slow.png");
  expect(project.graphicLogged.join("\n")).toContain("slow.png");
});

describe("the log says how far Chrome got when it does not start", () => {
  const started = async (context = ctx) => {
    LIMITS.computer = 3000;
    const { folder, frameRate } = request;
    await expect(hyperframes.describe(context, { folder, frameRate })).rejects.toThrow(TOO_BUSY);
    const log = project.logged.join("\n");
    expect(log).toContain("while starting Chrome");
    return log;
  };

  test("its program was not even started", async () => {
    chrome.ignores = "start";
    expect(await started()).toContain("Chrome's program had not been started");
  });

  // Windows cannot start a script as if it were a program.
  test.skipIf(process.platform === "win32")("it started and said nothing", async () => {
    const chromePath = join(project.root, "silent chrome");
    await writeFile(chromePath, "#!/bin/sh\nexec sleep 600\n", { mode: 0o755 });
    expect(await started({ ...ctx, chromePath })).toMatch(
      /Chrome's program was started after \d+\.\d s and is still there\. It never said where it can be reached/,
    );
  });

  test("it could be reached and did not answer", async () => {
    const loading = new Loading(() => {});
    const says = (channel: string, text: string) => loading.logger(channel)?.(text);
    says("puppeteer:browsers:launcher", `Launched ${process.pid}`);
    says("puppeteer:protocol:SEND ►", '{"method":"Browser.getVersion","id":1}');
    const silent = await loading.report(undefined, "The story", 0);
    expect(silent).toMatch(/It could be reached after 0\.\d s and has not answered/);
    says("puppeteer:protocol:RECV ◀", '{"id":1,"result":{}}');
    const answered = await loading.report(undefined, "The story", 0);
    expect(answered).toMatch(/It could be reached after 0\.\d s and last answered after 0\.\d s/);
  });
});

test("a page that gives odd answers does not change what the user is told", async () => {
  disk.silent = "slow.png";
  const odd = `Object.defineProperty(document, "readyState", { get() { const a = {}; a.a = a; return a } })`;
  const folder = await project.changedGraphic("odd", (source) =>
    source.replace("<head>", `<head><script>${odd}</script><img src="slow.png" />`),
  );
  await writeFile(join(folder, "src", "slow.png"), "a picture");
  const describing = hyperframes.describe(ctx, { folder, frameRate: request.frameRate });
  await expect(describing).rejects.toThrow(TOO_BUSY);
  expect(project.logged.join("\n")).toContain("The page cannot be asked");
});

// A disk that is busy with other work can hold everything up for most of a minute.
describe("a computer that is slow for a while", () => {
  const FIRST = "<head>";
  const described = async (name: string, head = "") => {
    const folder = await project.changedGraphic(name, (source) =>
      source.replace(FIRST, `${FIRST}${head}`),
    );
    await writeFile(join(folder, "src", "more.js"), "window.more = true;");
    return hyperframes.describe(ctx, { folder, frameRate: request.frameRate });
  };
  const MORE = '<script src="more.js"></script>';
  const FAULT = { settings: [], problems: [{ severity: "error", message: ENDLESS }] };

  test.each([
    ["page", "index.html"],
    ["file", "more.js"],
  ])("does not stop a good graphic whose %s comes late", async (what, silent) => {
    Object.assign(disk, { silent, late: LATE });
    expect(await described(`late ${what}`, MORE)).toMatchObject({ length: 90, problems: [] });
  });

  test.each([
    ["page", "index.html"],
    ["file", "more.js"],
  ])("is what is to blame when the %s never comes, and not the graphic", async (what, silent) => {
    disk.silent = silent;
    await expect(described(`no ${what}`, MORE)).rejects.toThrow(TOO_BUSY);
  });

  test("is not to blame for a script that never ends", async () => {
    Object.assign(disk, { silent: "index.html", late: LATE, given: () => hurryGraphic() });
    expect(await described("late endless", "<script>for (;;);</script>")).toEqual(FAULT);
  });

  test("is not to blame for it either where Chrome cannot tell what a page uses", async () => {
    LIMITS.graphic = SHORT;
    chrome.cannotMeasure = true;
    expect(await described("not measured", "<script>for (;;);</script>")).toEqual(FAULT);
  });

  test("does not hold up a render for ever, but it may be a little slow in every frame", async () => {
    // Of each frame, what takes the computer over `SHORT` counts, and all of them share this.
    const forAll = 5000;
    // What a slow computer takes in each frame before it asks for the picture comes on top.
    let before = 0;
    let frameBegan = 0;
    onStep = (during) => {
      if (during === "drawing a frame") frameBegan ||= performance.now();
    };
    disk.silent = "slow.png";
    disk.held = () => {
      // The page can ask for the first one while it loads.
      if (!frameBegan) return;
      before += performance.now() - frameBegan;
      Object.assign(LIMITS, { graphic: SHORT, render: forAll + before });
    };
    const folder = await project.changedGraphic("slow frames", (source) =>
      source.replace(
        "const { side,",
        `addEventListener("hf-seek", ({ detail }) => {
          card.style.background = \`url("slow.png?\${detail.time}")\`;
        });
        const { side,`,
      ),
    );
    await writeFile(join(folder, "src", "slow.png"), "a picture");
    let drawn = 0;
    const progress = (done: number) => {
      drawn = done;
      frameBegan = performance.now();
    };
    const render = (late: number) => {
      disk.late = late;
      before = 0;
      frameBegan = 0;
      const job = { ...neverCancelled(), progress };
      return hyperframes.render(ctx, { ...request, folder, to: 4 }, job);
    };
    // Together these take more than the computer may take for all of them, if it counted them as one.
    await expect(render(3500)).resolves.toEqual({ frames: 4 });
    // Each comes well within the time that the computer has for one frame.
    await expect(render(LATE)).rejects.toThrow(
      /^The computer was too busy to draw the graphic in time\./,
    );
    expect(drawn).toBeGreaterThan(0);
    expect(drawn).toBeLessThan(4);
  });

  // The page takes no file while a script runs, not even the rest of itself.
  test("is not to blame for a file that a script which never ends keeps out", async () => {
    LIMITS.graphic = SHORT;
    const head = '<img src="more.js" /><script>for (;;);</script>';
    expect(await described("kept out", head)).toEqual(FAULT);
  });

  test("is not to blame for a page that asks for one file after another", async () => {
    LIMITS.graphic = SHORT;
    const head = `<script>
      let count = 0;
      const next = () => {
        const more = document.createElement("script");
        more.src = "more.js?" + count++;
        more.onload = next;
        document.head.append(more);
      };
      next();
    </script>`;
    expect(await described("one after another", head)).toEqual(FAULT);
  });

  // Chrome reads no more of it than it needs for now, and so never says that it has come.
  test("is not to blame for a long sound beside something that never comes", async () => {
    onStep = (during) => {
      if (during === "getting ready to be drawn") LIMITS.graphic = SHORT;
    };
    const head = '<audio src="long.wav" preload="auto"></audio>';
    const folder = await project.changedGraphic("sound", (source) =>
      source.replace(FIRST, `${FIRST}${head}<script>window.__hfTimelinesBuilding = true</script>`),
    );
    await run(ctx.ffmpegPath, [
      ...["-v", "error", "-f", "lavfi", "-i", "sine=r=48000:d=120", "-ac", "2"],
      join(folder, "src", "long.wav"),
    ]);
    const message = "The graphic did not get ready to be drawn in time.";
    const found = await hyperframes.describe(ctx, { folder, frameRate: request.frameRate });
    expect(found).toEqual({ settings: [], problems: [{ severity: "error", message }] });
  });

  test("does not hold up a cancel", async () => {
    disk.silent = "index.html";
    for (const work of works) {
      chrome.last = undefined;
      const cancel = new AbortController();
      const asked = new Promise<void>((done) => {
        disk.held = done;
      });
      const working = work(cancel.signal);
      await asked;
      cancel.abort();
      const stopped = { name: "RenderCancelled", stopped: true };
      expect(await outcome(working, 5000)).toMatchObject(stopped);
    }
  });

  test("does not stop a preview whose file comes late", async () => {
    const folder = await project.changedGraphic("late preview", (source) =>
      source.replace(FIRST, `${FIRST}<img src="slow.png" />`),
    );
    await writeFile(join(folder, "src", "slow.png"), "a picture");
    const browser = await launchChrome(ctx.chromePath);
    try {
      const { size } = request;
      const prepared = await hyperframes.preparePreview(ctx, { ...request, folder });
      // More than the graphic's own time in page/preview.js, which a test cannot change.
      const hold = (path: string) =>
        path.includes("slow.png")
          ? new Promise<void>((done) => setTimeout(done, 18_000))
          : undefined;
      const preview = await openPreview(browser, prepared, size, { hold });
      await preview.waitForReady();
      expect(await preview.events()).toEqual([{ type: "ready", length: 90 }]);
      await preview.close();
    } finally {
      await browser.close();
    }
  });

  // Once a script is known to run, only Chrome's main program can tell that it has ended.
  test.skipIf(process.platform === "win32")(
    "does not stop a good graphic whose script works for long as Chrome stands still",
    async () => {
      // The page's own clock stands still, so the script goes by the browser's.
      const script = `<script>
        console.warn("working");
        const { now } = motionwright.browser;
        for (const end = now() + 8000; now() < end; );
      </script>`;
      const describing = described("works for long", script);
      await vi.waitUntil(() => project.graphicLogged.some((line) => line.includes("working")), {
        timeout: 90_000,
      });
      // Enough for the script, and not for what follows.
      hurryGraphic(12_000);
      const wait = (time: number) => new Promise((done) => setTimeout(done, time));
      await wait(5000);
      const main = chrome.last?.process()?.pid ?? 0;
      expect(main).toBeGreaterThan(0);
      process.kill(main, "SIGSTOP");
      await wait(16_000);
      goOn(main);
      restoreLimits();
      expect(await describing).toMatchObject({ length: 90, problems: [] });
    },
  );

  // Windows has no signal that makes a program stand still.
  test.skipIf(process.platform === "win32")("does not stop a good render", async () => {
    let frozen: number[] = [];
    let resumed = new Promise<void>(() => {});
    const progress = async (done: number) => {
      if (done !== 5) return;
      const session = await chrome.last?.target().createCDPSession();
      const { processInfo } = (await session?.send("SystemInfo.getProcessInfo")) ?? {
        processInfo: [],
      };
      frozen = processInfo.filter(({ type }) => type === "renderer").map(({ id }) => id);
      for (const id of frozen) process.kill(id, "SIGSTOP");
      hurryGraphic();
      resumed = new Promise((done) => setTimeout(done, LATE)).then(() => {
        for (const id of frozen) goOn(id);
        restoreLimits();
      });
    };
    const output = join(project.root, "slow frames");
    const range = { ...request, to: 40, format: "png-sequence", output } as const;
    const render = hyperframes.render(ctx, range, { ...neverCancelled(), progress });
    await expect(render).resolves.toEqual({ frames: 40 });
    expect(frozen).not.toEqual([]);
    await resumed;
    // Asking Chrome what its programs do must not take the transparency from the frames after that.
    const [last] = (await readdir(output)).sort().slice(-1);
    const pixels = await readPixels(ctx, join(output, last ?? ""), request.size.width);
    expect(pixels.at(1, 1)).toEqual([0, 0, 0, 0]);
  });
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
      hurryComputer();
    };
    try {
      const describing = hyperframes.describe(ctx, { folder, frameRate: request.frameRate });
      await expect(describing).rejects.toThrow(TOO_BUSY);
    } finally {
      if (frozen) goOn(frozen);
    }
    const log = project.logged.join("\n");
    expect(log).toMatch(/Script \(asked for after \d+\.\d s, held, answered\)/);
    expect(log).toContain("Chrome's network part does not answer");
  },
);

// Chrome starts another such program at once, but what was on a canvas is lost until it is drawn again.
describe("when the program that draws for Chrome ends", () => {
  const STOPPED = {
    message:
      "Chrome's drawing part stopped while this graphic was drawn. The graphic itself is probably all right. Try again.",
  };
  const FORMATS = { prores4444: "mov", "webm-alpha": "webm", "png-sequence": "pictures" } as const;
  /** A bar on a canvas. `everyFrame` draws it again in each, `more` comes after that. */
  const withCanvas = async (name: string, everyFrame: boolean, more = "") => {
    const folder = await project.changedGraphic(name, (source) =>
      source.replace(
        "<body>",
        `<body><canvas id="bar" width="160" height="90" style="position: fixed; inset: 0"></canvas>
        <script>
          const paint = bar.getContext("2d");
          const draw = () => {
            paint.clearRect(0, 0, 160, 90);
            paint.fillStyle = "#0f0";
            paint.fillRect(0, 0, 160, 20);
          };
          draw();
          ${everyFrame ? 'addEventListener("hf-seek", draw);' : ""}
        </script>${more}`,
      ),
    );
    await writeFile(join(folder, "src", "more.js"), "window.more = true;");
    return folder;
  };
  const endPainter = async () => {
    const session = await chrome.last?.target().createCDPSession();
    const { processInfo } = (await session?.send("SystemInfo.getProcessInfo")) ?? {};
    const id = processInfo?.find(({ type }) => type === "GPU")?.id;
    if (!id) throw new Error("Chrome has no program that draws");
    process.kill(id, "SIGKILL");
  };
  /** How often `endBefore` has ended it. */
  let ended = 0;
  /** Ends it before the picture of each of these frames. */
  const endBefore = (frames: number[]) => {
    let hasBegun = false;
    onStep = (during) => {
      hasBegun ||= during === "drawing a frame";
    };
    let frame = 0;
    ended = 0;
    chrome.beforePicture = async () => {
      if (!hasBegun || !frames.includes(frame++)) return;
      await endPainter();
      ended++;
    };
  };

  test.each(Object.entries(FORMATS))(
    "a render stops, and leaves nothing behind: %s",
    async (format, ending) => {
      const folder = await withCanvas(`canvas ${ending}`, true);
      const output = join(project.root, `no drawing part.${ending}`);
      const whole = { ...request, folder, output, format: format as keyof typeof FORMATS };
      for (const frames of [[4], [9]]) {
        project.logged.length = 0;
        endBefore(frames);
        await expect(hyperframes.render(ctx, whole, neverCancelled())).rejects.toMatchObject(
          STOPPED,
        );
        expect(ended).toBe(1);
        expect(existsSync(output)).toBe(false);
        expect(project.logged.join("\n")).toContain(`noticed at frame ${frames[0]}`);
      }
    },
  );

  test("a still stops, and leaves nothing behind", async () => {
    const folder = await withCanvas("canvas still", true);
    const output = join(project.root, "no drawing part.png");
    endBefore([0]);
    const still = hyperframes.still(
      ctx,
      { ...request, folder, frame: 7, output },
      neverCancelled(),
    );
    await expect(still).rejects.toMatchObject(STOPPED);
    expect(existsSync(output)).toBe(false);
    expect(project.logged.join("\n")).toContain("noticed at frame 7");
  });

  // No real Chrome could be made to do this. It is what a second one beside the first may mean.
  test("one that was ending at the last picture is noticed, and one that stays is not blamed", async () => {
    const outputs = ["graphic.mov", "graphic.png"].map((name) => join(project.root, name));
    for (const [which, pictures] of [10, 1].entries()) {
      for (const left of [8, 7]) {
        await Promise.all(outputs.map((output) => rm(output, { force: true })));
        let hasBegun = false;
        let taken = 0;
        let looks = 0;
        onStep = (during) => {
          hasBegun ||= during === "drawing a frame";
        };
        chrome.beforePicture = async () => {
          if (hasBegun) taken++;
        };
        chrome.painters = () => (taken < pictures ? [7] : looks++ < 3 ? [7, 8] : [left]);
        const work = works[which]?.(neverCancelled().signal);
        if (left === 8) await expect(work).rejects.toMatchObject(STOPPED);
        else await work;
        expect(looks).toBeGreaterThan(3);
        expect(existsSync(outputs[which] ?? "")).toBe(left === 7);
      }
    }
  });

  test("it is noticed if that was before the first frame, while the graphic loaded", async () => {
    const folder = await withCanvas("canvas load", false, '<script src="more.js"></script>');
    const output = join(project.root, "no drawing part.mov");
    let ending: Promise<void> | undefined;
    Object.assign(disk, { silent: "more.js", late: 1500, given: () => {} });
    disk.held = () => {
      ending = endPainter();
    };
    const render = hyperframes.render(ctx, { ...request, folder, output }, neverCancelled());
    await expect(render).rejects.toMatchObject(STOPPED);
    await ending;
    expect(existsSync(output)).toBe(false);
    expect(project.logged.join("\n")).toContain("noticed at frame 0");
  });

  test("the graphic is not blamed for what fails because of it", async () => {
    const folder = await withCanvas("canvas lost", true);
    const file = join(folder, "src", "index.html");
    const fails = `<canvas id="lost" width="9" height="9"></canvas><script>
      lost.getContext("webgl").clear(16384);
      lost.addEventListener("webglcontextlost", () => { throw new Error("lost it"); });
    </script>`;
    const both = `${fails}<script src="more.js"></script></body>`;
    await writeFile(file, (await readFile(file, "utf8")).replace("</body>", both));
    const output = join(project.root, "no drawing part.mov");
    const stops = async (noticed: string) => {
      project.logged.length = 0;
      const render = hyperframes.render(ctx, { ...request, folder, output }, neverCancelled());
      await expect(render).rejects.toMatchObject(STOPPED);
      const log = project.logged.join("\n");
      expect(log).toContain(`had ended, noticed ${noticed}`);
      // Chrome may not have started the next one yet.
      expect(log).toMatch(/At first there was \d+ \(.+\), last \d+ \(.+\), and then (none|\d+ \()/);
    };
    endBefore([4]);
    await stops("at frame ");
    // Here the picture itself fails.
    endBefore([4]);
    const end = chrome.beforePicture;
    chrome.beforePicture = async () => {
      await end();
      if (ended > 0) throw new Error("no picture");
    };
    project.graphicLogged.length = 0;
    await stops("at frame 4");
    // What failed first is not lost.
    expect(project.logged.join("\n")).toContain("Something else had failed first");
    expect(project.graphicLogged.join("\n")).toContain("no picture");
    // And here a script does, before there is a frame.
    chrome.beforePicture = async () => {};
    await writeFile(join(folder, "src", "more.js"), 'throw new Error("nothing to draw on");');
    Object.assign(disk, { silent: "more.js", late: 1500, given: () => {}, held: endPainter });
    await stops("while it loaded");
  });

  test("a picture that Chrome refuses while it runs is no reason to say so", async () => {
    let pictures = 0;
    chrome.beforePicture = async () => {
      // The first one is of the empty page.
      if (++pictures === 6) throw new Error("Unable to capture screenshot");
    };
    const output = join(project.root, "refused.mov");
    const render = hyperframes.render(ctx, { ...request, output }, neverCancelled());
    await expect(render).rejects.toThrow("The graphic could not be drawn. The log says more.");
    expect(existsSync(output)).toBe(false);
    expect(project.logged.join("\n")).toMatch(
      /Chrome failed at frame 4, after \d+\.\d s\. Its drawing part is not known to have ended/,
    );
    expect(project.graphicLogged.join("\n")).toContain("Unable to capture screenshot");
  });

  test("one that ended before the graphic was opened is no reason to stop", async () => {
    // As when Chrome finds as it starts that it cannot use this computer's graphics card.
    let pictures = 0;
    chrome.beforePicture = async () => {
      if (++pictures === 1) await endPainter();
    };
    const folder = await withCanvas("canvas early", false);
    const output = join(project.root, "canvas early");
    const range = { ...request, folder, format: "png-sequence", output } as const;
    await expect(hyperframes.render(ctx, range, neverCancelled())).resolves.toEqual({ frames: 10 });
    expect(pictures).toBeGreaterThan(10);
    for (const name of await readdir(output)) {
      const pixels = await readPixels(ctx, join(output, name), request.size.width);
      expect(pixels.at(80, 10)).toEqual([0, 255, 0, 255]);
    }
  });

  test("an ordinary render with a canvas is not stopped", async () => {
    const folder = await withCanvas("canvas well", true);
    const output = join(project.root, "canvas well");
    const range = { ...request, folder, format: "png-sequence", output } as const;
    await expect(hyperframes.render(ctx, range, neverCancelled())).resolves.toEqual({ frames: 10 });
    for (const name of await readdir(output)) {
      const pixels = await readPixels(ctx, join(output, name), request.size.width);
      expect(pixels.at(80, 10)).toEqual([0, 255, 0, 255]);
    }
    expect(project.logged).toEqual([]);
  });
});

/** Lets a program that was stopped with `SIGSTOP` go on, if it has not ended since. */
function goOn(program: number): void {
  try {
    process.kill(program, "SIGCONT");
  } catch {
    // It has ended with its Chrome.
  }
}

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

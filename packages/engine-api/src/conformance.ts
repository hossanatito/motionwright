// The tests every engine must pass. Import this only from a test file: it needs Vitest, Chrome and
// FFmpeg. `docs/agreements/engine-interface.md` says how to run it against a new engine.
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from "vitest";
import { childPrograms } from "./processes.js";
import { isPlainName, settingProblems } from "./settings.js";
import { launchChrome, openPreview } from "./test-tools.js";
import type {
  Engine,
  EngineContext,
  GraphicTarget,
  RenderFormat,
  RenderRequest,
  Setting,
  Size,
} from "./types.js";

export {
  browserScript,
  COUNTS_LOOKUPS,
  launchChrome,
  lookupsBy,
  openPreview,
  testContext,
} from "./test-tools.js";

const FRAME_RATE = { num: 30, den: 1 };
/** 29.97 frames a second, which no whole number of milliseconds a frame can give. */
const ODD_FRAME_RATE = { num: 30000, den: 1001 };
const SMALL: Size = { width: 640, height: 360 };
/** Small enough that twice its size is quick to draw. */
const TINY: Size = { width: 320, height: 180 };
/** Long enough that a render of the whole graphic is still going when it is cancelled. */
const LENGTH = 90;
/** The seconds an engine has to answer a cancel, with its clean-up done. */
const CANCEL_LIMIT = 5;
/**
 * For one test or hook on a slow machine, whose disk may stand still for 40 seconds. The whole suite
 * takes well under a minute on most.
 */
const TIMEOUT = 120_000;

const FORMATS: { format: RenderFormat; extension: string; codecs: string[] }[] = [
  { format: "prores4444", extension: ".mov", codecs: ["prores"] },
  { format: "webm-alpha", extension: ".webm", codecs: ["vp8", "vp9"] },
  { format: "png-sequence", extension: "", codecs: ["png"] },
];

/**
 * Defines a Vitest suite that holds an engine to the interface. `setup` runs once; the suite gives
 * the engine a temporary `workDir` of its own in place of the one in `ctx`.
 *
 * It works on a graphic made from `template`, or from the engine's own choice if that is left out.
 * With its default settings the graphic must leave part of the picture empty and look different on
 * every frame from 5 to 20. It must have a text setting and an image setting that both show on
 * frame 10, and draw something there whose size is given in pixels.
 */
export function defineEngineTests(
  name: string,
  setup: () => Promise<{ engine: Engine; ctx: EngineContext; template?: string }>,
): void {
  describe(`${name} engine`, { timeout: TIMEOUT }, () => {
    let engine: Engine;
    let ctx: EngineContext;
    let template: string | undefined;
    let browser: Browser;
    let root: string;
    /** What the engine has logged, to go with a failure. */
    const logged: string[] = [];
    /** A project folder holding one graphic, which no test changes. */
    let projectFolder: string;
    let folder: string;

    beforeAll(async () => {
      const given = await setup();
      engine = given.engine;
      template = given.template;
      root = await mkdtemp(join(tmpdir(), "mw-engine-"));
      const noting = (write: (text: string) => void) => (text: string) => {
        logged.push(text);
        write(text);
      };
      ctx = {
        ...given.ctx,
        workDir: await newFolder("work"),
        log: noting(given.ctx.log),
        logGraphic: noting(given.ctx.logGraphic),
      };
      browser = await launchChrome(ctx.chromePath);
      projectFolder = await newFolder("project");
      folder = join(projectFolder, "graphics", "title");
      await engine.create(ctx, { folder, length: LENGTH, frameRate: FRAME_RATE, template });
    }, TIMEOUT);

    afterAll(async () => {
      await browser?.close();
      // Windows can hold on to a file for a moment after the program using it has ended.
      if (root) await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }, TIMEOUT);

    async function newFolder(...names: string[]): Promise<string> {
      const path = join(root, ...names);
      await mkdir(path, { recursive: true });
      return path;
    }

    const target = (changes: Partial<GraphicTarget> = {}): GraphicTarget => ({
      folder,
      projectFolder,
      values: {},
      size: SMALL,
      frameRate: FRAME_RATE,
      ...changes,
    });

    let stills = 0;
    async function still(frame: number, changes: Partial<GraphicTarget> = {}): Promise<Picture> {
      const output = join(await newFolder("stills"), `${stills++}.png`);
      await engine.still(ctx, { ...target(changes), frame, output }, { signal: neverCancelled() });
      return onlyFrame(await readPictures(ctx, output, ["png"]));
    }

    /** Opens the preview, shows some frames in turn, and pictures the last one. */
    async function preview(frames: number[], changes: Partial<GraphicTarget> = {}) {
      const request = target(changes);
      const page = await openPreview(
        browser,
        await engine.preparePreview(ctx, request),
        request.size,
      );
      try {
        await page.waitForReady();
        for (const frame of frames) {
          await page.show(frame);
          await page.waitForShown(frame);
        }
        const file = await page.page.screenshot({ omitBackground: true });
        const path = join(await newFolder("previews"), `${stills++}.png`);
        await writeFile(path, file);
        return {
          picture: onlyFrame(await readPictures(ctx, path, ["png"])),
          events: await page.events(),
          refused: page.refused,
        };
      } finally {
        await page.close();
      }
    }

    /** A cancel that remembers when it was asked for. */
    function newCancel() {
      const controller = new AbortController();
      const cancel = {
        signal: controller.signal,
        askedAt: 0,
        abort() {
          if (controller.signal.aborted) return;
          logged.length = 0;
          cancel.askedAt = performance.now();
          controller.abort();
        },
      };
      return cancel;
    }

    /**
     * Expects cancelled work to end as it should, in time, with nothing in `outputs`. Answers with
     * whether the engine says that everything has stopped.
     */
    async function expectCancelled(
      cancel: ReturnType<typeof newCancel>,
      work: Promise<unknown>,
      outputs: string,
    ): Promise<boolean> {
      // Gives an engine that carries on a chance to end before the next test looks for its programs.
      onTestFinished(async () => {
        await Promise.race([Promise.allSettled([work]), wait(20_000)]);
      }, TIMEOUT);
      // Well past the limit, so that a failure can say how long it really took.
      const outcome = await Promise.race([
        work.then(
          () => "it carried on to the end",
          (error) => error,
        ),
        wait(30_000).then(() => "it had not stopped after 30 seconds"),
      ]);
      const seconds = (performance.now() - cancel.askedAt) / 1000;
      const story = `after ${seconds.toFixed(1)} seconds; the engine logged: ${logged.join("; ")}`;
      expect(outcome, story).toMatchObject({
        name: "RenderCancelled",
        stopped: expect.any(Boolean),
      });
      expect(seconds, `seconds to stop, ${story}`).toBeLessThan(CANCEL_LIMIT);
      expect(await readdir(outputs), "files left behind").toEqual([]);
      return outcome.stopped;
    }

    async function settingId(type: Setting["type"]): Promise<string> {
      const { settings } = await engine.describe(ctx, { folder, frameRate: FRAME_RATE });
      const setting = settings.find((candidate) => candidate.type === type);
      if (setting === undefined) throw new Error(`The starting graphic has no ${type} setting`);
      return setting.id;
    }

    test("has a complete manifest", () => {
      expect(engine.manifest).toEqual({
        id: expect.toSatisfy(isPlainName, "an id the project format allows"),
        name: expect.stringMatching(/\S/),
        version: expect.stringMatching(/\S/),
        engineVersion: expect.stringMatching(/\S/),
        apiVersion: 1,
        license: expect.stringMatching(/\S/),
        templates: expect.any(Array),
      });
      const { templates } = engine.manifest;
      expect(new Set(templates.map(({ id }) => id)).size).toBe(templates.length);
      for (const listed of templates) {
        expect(listed).toEqual({
          id: expect.toSatisfy(isPlainName, "an id the project format allows"),
          name: expect.stringMatching(/\S/),
          seconds: expect.toSatisfy((seconds) => seconds > 0 && seconds < Infinity, "a length"),
        });
      }
    });

    test("creates a graphic from every template it lists", async () => {
      for (const { id, seconds } of engine.manifest.templates) {
        const made = join(root, "templates", id);
        const length = Math.round(seconds * 30);
        await engine.create(ctx, { folder: made, length, frameRate: FRAME_RATE, template: id });
        const description = await engine.describe(ctx, { folder: made, frameRate: FRAME_RATE });
        expect(description.length, id).toBe(length);
        expect(description.problems.filter((problem) => problem.severity === "error")).toEqual([]);
        expect(settingProblems(description.settings)).toEqual([]);
      }
    });

    test("creates a graphic of the asked length with no errors", async () => {
      const description = await engine.describe(ctx, { folder, frameRate: FRAME_RATE });
      expect(description.length).toBe(LENGTH);
      expect(description.problems.filter((problem) => problem.severity === "error")).toEqual([]);
      expect(settingProblems(description.settings)).toEqual([]);
    });

    test("reports a problem when the source is broken", async () => {
      const broken = join(root, "broken");
      await engine.create(ctx, { folder: broken, length: 30, frameRate: FRAME_RATE, template });
      await cutFilesInHalf(broken);
      const description = await engine.describe(ctx, { folder: broken, frameRate: FRAME_RATE });
      expect(description.problems).toContainEqual(
        expect.objectContaining({ severity: "error", message: expect.stringMatching(/\S/) }),
      );
      // `graphic.json` allows no length of 0, so a source that cannot tell gives none.
      const length = "a length of at least 1, or none";
      expect(description.length ?? 1, length).toBeGreaterThanOrEqual(1);
    });

    test("previews in an isolated page with no network", async () => {
      const { picture, events, refused } = await preview([10]);
      expect(events).toEqual([
        { type: "ready", length: LENGTH },
        { type: "shown", frame: 10 },
      ]);
      expect(refused, "requests from outside the preview folder").toEqual([]);
      expectTransparentBackground(picture);
    });

    test("previews a frame the same whichever was shown before it", async () => {
      const direct = await preview([10]);
      const other = await preview([20]);
      const goneBack = await preview([20, 10]);
      expect(difference(direct.picture, other.picture)).toBeGreaterThan(SAME);
      expect(difference(direct.picture, goneBack.picture)).toBeLessThanOrEqual(SAME);
    });

    test("takes a still at the asked size with a transparent background", async () => {
      const picture = await still(10);
      expect(sizeOf(picture)).toEqual(SMALL);
      expectTransparentBackground(picture);
    });

    describe("rendering frames 5 to 15", () => {
      let near: { 5: Picture; 6: Picture; 13: Picture; 14: Picture };

      beforeAll(async () => {
        const [five, six, thirteen, fourteen] = await Promise.all([
          still(5),
          still(6),
          still(13),
          still(14),
        ] as const);
        near = { 5: five, 6: six, 13: thirteen, 14: fourteen };
      }, TIMEOUT);

      test.each(FORMATS)("renders exactly those frames as $format", async (as) => {
        const output = join(await newFolder(`range-${as.format}`), `graphic${as.extension}`);
        const steps: [number, number][] = [];
        const result = await engine.render(
          ctx,
          { ...target(), from: 5, to: 15, format: as.format, output },
          {
            signal: neverCancelled(),
            progress: (done, total) => steps.push([done, total]),
          },
        );
        expect(result).toEqual({ frames: 10 });

        if (as.format !== "png-sequence") {
          expect(await readFrameRate(ctx, output)).toBeCloseTo(30, 2);
        }
        const frames = await readPictures(ctx, output, as.codecs);
        expect(frames).toHaveLength(10);
        for (const frame of frames) {
          expect(sizeOf(frame)).toEqual(SMALL);
          expectTransparentBackground(frame);
        }

        const first = frames[0] as Picture;
        const last = frames[9] as Picture;
        expect(
          difference(first, near[5]),
          "the first frame is frame 5, not its neighbour",
        ).toBeLessThan(difference(first, near[6]));
        expect(difference(first, near[5]), "frame 5 looks like its still").toBeLessThan(CLOSE);
        expect(
          difference(last, near[14]),
          "the last frame is frame 14, not its neighbour",
        ).toBeLessThan(difference(last, near[13]));

        expect(steps.at(-1), "progress ends at the total").toEqual([10, 10]);
        for (const [at, [done, total]] of steps.entries()) {
          expect(total, "the total stays the same").toBe(10);
          expect(done, "progress never goes down").toBeGreaterThanOrEqual(steps[at - 1]?.[0] ?? 0);
        }
      });
    });

    // Also the only test of the graphic the engine starts with when no template is named.
    test("keeps to a frame rate that is not a whole number", async () => {
      const odd = target({ folder: join(root, "odd"), frameRate: ODD_FRAME_RATE });
      const { folder, frameRate } = odd;
      await engine.create(ctx, { folder, length: 45, frameRate });
      const description = await engine.describe(ctx, { folder, frameRate });
      expect(description.length).toBe(45);
      expect(description.problems.filter((problem) => problem.severity === "error")).toEqual([]);

      const outputs = await newFolder("odd-renders");
      for (const { format, extension, codecs } of FORMATS.slice(0, 2)) {
        const output = join(outputs, `graphic${extension}`);
        const result = await engine.render(
          ctx,
          { ...odd, from: 39, to: 45, format, output },
          { signal: neverCancelled(), progress() {} },
        );
        expect(result).toEqual({ frames: 6 });
        expect(await readPictures(ctx, output, codecs)).toHaveLength(6);
        const rate = "frames a second in the rendered file";
        expect(await readFrameRate(ctx, output), rate).toBeCloseTo(29.97, 2);
      }
    });

    test.each(FORMATS)("stops within 5 seconds when cancelled, leaving no $format", async (as) => {
      const outputs = await newFolder(`cancelled-${as.format}`);
      const cancel = newCancel();
      const firstFrame = Promise.withResolvers<void>();
      const render = engine.render(
        ctx,
        {
          ...target(),
          from: 0,
          to: LENGTH,
          format: as.format,
          output: join(outputs, `graphic${as.extension}`),
        },
        {
          signal: cancel.signal,
          progress: (done) => {
            if (done > 0) firstFrame.resolve();
          },
        },
      );
      await Promise.race([firstFrame.promise, render]);
      cancel.abort();
      await expectCancelled(cancel, render, outputs);
    });

    test("stops a render that is cancelled on its last frame", async () => {
      const outputs = await newFolder("cancelled-late");
      const cancel = newCancel();
      const lastFrame = Promise.withResolvers<void>();
      const render = engine.render(
        ctx,
        { ...target(), from: 0, to: 5, format: "prores4444", output: join(outputs, "graphic.mov") },
        {
          signal: cancel.signal,
          progress: (done, total) => {
            if (done !== total) return;
            // At once, and not after the engine has had time to finish.
            cancel.abort();
            lastFrame.resolve();
          },
        },
      );
      await Promise.race([lastFrame.promise, render]);
      expect(cancel.signal.aborted, "the engine reported its last frame").toBe(true);
      await expectCancelled(cancel, render, outputs);
    });

    test("stops a still that is cancelled part-way", async () => {
      const outputs = await newFolder("cancelled-still");
      const began = Date.now();
      await still(10);
      const usual = Date.now() - began;
      const stopped: boolean[] = [];

      for (const share of [0, 0.25, 0.5, 0.75, 0.9]) {
        const output = join(outputs, "graphic.png");
        const cancel = newCancel();
        let ended = false;
        const picture = engine.still(
          ctx,
          { ...target(), frame: 10, output },
          { signal: cancel.signal },
        );
        const end = () => {
          ended = true;
        };
        picture.then(end, end);
        await wait(usual * share);
        // A still that was quicker than the first one was not cancelled, and may leave its file.
        if (ended && share > 0) {
          await picture;
          await rm(output, { force: true });
          continue;
        }
        cancel.abort();
        stopped.push(await expectCancelled(cancel, picture, outputs));
      }
      // A busy machine can be too slow for one of them, but not for them all.
      expect(stopped, "whether everything had stopped").toContain(true);
    });

    test.each(["finished", "cancelled", "failed"])(
      "leaves no program running after a render is %s",
      async (how) => {
        const outputs = await newFolder(`programs-${how}`);
        const cancel = new AbortController();
        let output = join(outputs, "graphic.mov");
        if (how === "failed") {
          // No engine can write here, as a file is where the folder should be.
          await writeFile(join(outputs, "file"), "");
          output = join(outputs, "file", "graphic.mov");
        }
        let saysStopped = false;
        const outcome = await engine
          .render(
            ctx,
            { ...target(), from: 0, to: 5, format: "prores4444", output },
            {
              signal: cancel.signal,
              progress: () => {
                if (how === "cancelled") cancel.abort();
              },
            },
          )
          .then(
            () => "finished",
            (error) => {
              saysStopped = error.stopped === true;
              return error.name === "RenderCancelled" ? "cancelled" : "failed";
            },
          );
        expect(outcome).toBe(how);

        // A program that has been stopped can take a moment to go, unless the engine says that all
        // have gone. The app deletes their files then.
        const own = browser.process()?.pid;
        const deadline = Date.now() + 5000;
        let running = await childPrograms(own);
        while (running.length > 0 && !saysStopped && Date.now() < deadline) {
          await wait(250);
          running = await childPrograms(own);
        }
        expect(running, "programs still running").toEqual([]);
      },
    );

    test("does not begin work that is already cancelled", async () => {
      const outputs = await newFolder("never-begun");
      const signal = AbortSignal.abort();
      const render: RenderRequest = {
        ...target(),
        from: 0,
        to: 5,
        format: "prores4444",
        output: join(outputs, "graphic.mov"),
      };
      const picture = { ...target(), frame: 0, output: join(outputs, "graphic.png") };
      const cancelled = { name: "RenderCancelled", stopped: true };
      await expect(engine.render(ctx, render, { signal, progress() {} })).rejects.toMatchObject(
        cancelled,
      );
      await expect(engine.still(ctx, picture, { signal })).rejects.toMatchObject(cancelled);
      expect(await readdir(outputs), "files left behind").toEqual([]);
    });

    test("shows a changed text setting", async () => {
      const text = await settingId("text");
      const [before, after] = await Promise.all([
        still(10),
        still(10, { values: { [text]: "Žebra" } }),
      ]);
      expect(difference(before, after)).toBeGreaterThan(SAME);
    });

    test("shows a picture from the project's media and from the graphic's own folder", async () => {
      const image = await settingId("image");
      const media = join(await newFolder("project", "media"), "my logo é.png");
      await run(ctx.ffmpegPath, [
        ...["-v", "error", "-f", "lavfi", "-i", "color=c=magenta:s=64x64"],
        ...["-frames:v", "1", media],
      ]);
      const own = join(root, "project", "graphics", "own picture");
      await engine.create(ctx, { folder: own, length: LENGTH, frameRate: FRAME_RATE, template });
      await mkdir(join(own, "pictures"));
      await copyFile(media, join(own, "pictures", "mark.png"));

      const fromMedia = { values: { [image]: "media/my logo é.png" } };
      const fromOwn = { folder: own, values: { [image]: "pictures/mark.png" } };
      const none = { values: { [image]: "" } };

      const stills = await Promise.all([still(10, none), still(10, fromMedia), still(10, fromOwn)]);
      // Previews share one Chrome, where only the page in front is sure to keep drawing.
      const previews = [
        await preview([10], none),
        await preview([10], fromMedia),
        await preview([10], fromOwn),
      ];
      for (const { refused } of previews) {
        expect(refused, "requests from outside the preview folder").toEqual([]);
      }
      for (const pictures of [stills, previews.map((preview) => preview.picture)]) {
        const [without, media, own] = pictures as [Picture, Picture, Picture];
        expect(difference(without, media)).toBeGreaterThan(SAME);
        expect(difference(media, own)).toBeLessThanOrEqual(SAME);
      }
    });

    test.each<Size>([
      { width: 1920, height: 1080 },
      { width: 1080, height: 1920 },
    ])("works at $width by $height", async (size) => {
      const output = join(await newFolder(`size-${size.width}`), "graphic.mov");
      await engine.render(
        ctx,
        { ...target({ size }), from: 10, to: 12, format: "prores4444", output },
        { signal: neverCancelled(), progress() {} },
      );
      const pictures = [
        await still(10, { size }),
        (await preview([10], { size })).picture,
        ...(await readPictures(ctx, output, ["prores"])),
      ];
      expect(pictures).toHaveLength(4);
      for (const picture of pictures) {
        expect(sizeOf(picture)).toEqual(size);
        expectTransparentBackground(picture);
      }
    });

    test("draws twice the pixels at scale 2, with the same layout", async () => {
      const twice = { width: TINY.width * 2, height: TINY.height * 2 };
      const output = join(await newFolder("scaled"), "graphic.mov");
      await engine.render(
        ctx,
        { ...target({ size: TINY, scale: 2 }), from: 10, to: 11, format: "prores4444", output },
        { signal: neverCancelled(), progress() {} },
      );
      const rendered = onlyFrame(await readPictures(ctx, output, ["prores"]));
      expect(sizeOf(rendered), "the size of a render").toEqual(twice);
      const large = await still(10, { size: TINY, scale: 2 });
      expect(sizeOf(large), "the size of a still").toEqual(twice);

      const small = await still(10, { size: TINY });
      const changed = "how much of the picture changed when shrunk";
      expect(changedShare(small, halved(large)), changed).toBeLessThan(0.02);
      expect(changedShare(small, halved(rendered)), changed).toBeLessThan(0.02);
    });

    test("works in folders with spaces and accents", async () => {
      const home = await newFolder("Zoë Smith's vidéos");
      const accented = target({ folder: join(home, "Título 1"), projectFolder: home });
      const there = { ...ctx, workDir: await newFolder("Zoë Smith's vidéos", "work ü") };
      const { folder } = accented;
      await engine.create(there, { folder, length: 30, frameRate: FRAME_RATE, template });
      const description = await engine.describe(there, { folder, frameRate: FRAME_RATE });
      expect(description.length).toBe(30);

      const page = await openPreview(
        browser,
        await engine.preparePreview(there, accented),
        accented.size,
      );
      try {
        await page.waitForReady();
      } finally {
        await page.close();
      }

      const video = join(home, "título é.mov");
      await engine.render(
        there,
        { ...accented, from: 0, to: 2, format: "prores4444", output: video },
        { signal: neverCancelled(), progress() {} },
      );
      expect(await readPictures(ctx, video, ["prores"])).toHaveLength(2);
      const picture = join(home, "título é.png");
      await engine.still(
        there,
        { ...accented, frame: 0, output: picture },
        { signal: neverCancelled() },
      );
      expect(await readPictures(ctx, picture, ["png"])).toHaveLength(1);
    });

    test("has a guide for the AI", async () => {
      expect(await engine.guide()).toMatch(/\S/);
    });

    // Last, so that everything above has had its chance to leave something behind.
    test("keeps to its own part of the graphic's folder", async () => {
      expect(await readdir(folder)).toEqual(["src"]);
      const fresh = join(root, "fresh");
      await engine.create(ctx, { folder: fresh, length: LENGTH, frameRate: FRAME_RATE, template });
      expect(await fileList(folder)).toEqual(await fileList(fresh));
    });
  });
}

/** The most two pictures of the same frame may differ, on the scale of `difference`. */
const SAME = 0.5;
/** The most a frame may change by being stored as video. */
const CLOSE = 12;

interface Picture extends Size {
  /** Red, green, blue and opacity, one byte each. */
  pixels: Buffer;
}

function neverCancelled(): AbortSignal {
  return new AbortController().signal;
}

function sizeOf({ width, height }: Size): Size {
  return { width, height };
}

function onlyFrame(pictures: Picture[]): Picture {
  expect(pictures).toHaveLength(1);
  return pictures[0] as Picture;
}

function expectTransparentBackground({ pixels }: Picture): void {
  let empty = 0;
  let painted = 0;
  for (let at = 3; at < pixels.length; at += 4) {
    const opacity = pixels[at] as number;
    // Video storage can leave a trace of opacity in an empty area.
    if (opacity <= 4) empty++;
    else if (opacity >= 128) painted++;
  }
  const share = (count: number) => count / (pixels.length / 4);
  expect(share(empty), "share of the picture that is transparent").toBeGreaterThan(0.05);
  expect(share(painted), "share of the picture that is painted").toBeGreaterThan(0.001);
}

/**
 * How different two pictures look: the average gap between their colour values, 0 to 255, over the
 * parts painted in either.
 */
function difference(a: Picture, b: Picture): number {
  expect(sizeOf(a)).toEqual(sizeOf(b));
  let total = 0;
  let painted = 0;
  for (let at = 0; at < a.pixels.length; at += 4) {
    const opacityA = a.pixels[at + 3] as number;
    const opacityB = b.pixels[at + 3] as number;
    if (opacityA <= 4 && opacityB <= 4) continue;
    painted++;
    total += gapAt(at, a, b);
  }
  return painted === 0 ? 0 : total / painted;
}

/** The average gap between the colour values of the pixel at `at`, 0 to 255. */
function gapAt(at: number, a: Picture, b: Picture): number {
  const opacityA = a.pixels[at + 3] as number;
  const opacityB = b.pixels[at + 3] as number;
  let gap = Math.abs(opacityA - opacityB);
  for (let colour = at; colour < at + 3; colour++) {
    // Weighted by opacity, as the colour of an invisible pixel means nothing.
    const seenA = ((a.pixels[colour] as number) * opacityA) / 255;
    const seenB = ((b.pixels[colour] as number) * opacityB) / 255;
    gap += Math.abs(seenA - seenB);
  }
  return gap / 4;
}

/** How far apart two pictures are over their whole area, from 0 for the same to 1. */
function changedShare(a: Picture, b: Picture): number {
  expect(sizeOf(a)).toEqual(sizeOf(b));
  let total = 0;
  for (let at = 0; at < a.pixels.length; at += 4) total += gapAt(at, a, b);
  return total / 255 / (a.pixels.length / 4);
}

/** The picture at half its size, each pixel the average of four. */
function halved({ width, height, pixels }: Picture): Picture {
  const small = { width: width / 2, height: height / 2 };
  const result = Buffer.alloc(small.width * small.height * 4);
  for (let at = 0; at < result.length; at += 4) {
    const pixel = at / 4;
    const x = (pixel % small.width) * 2;
    const y = Math.floor(pixel / small.width) * 2;
    const four = [0, 1, width, width + 1].map((next) => (y * width + x + next) * 4);
    const opacity = four.reduce((sum, from) => sum + (pixels[from + 3] as number), 0);
    result[at + 3] = Math.round(opacity / 4);
    for (let colour = 0; colour < 3; colour++) {
      // Weighted by opacity, as the colour of an invisible pixel means nothing.
      const seen = four.reduce(
        (sum, from) => sum + (pixels[from + colour] as number) * (pixels[from + 3] as number),
        0,
      );
      result[at + colour] = opacity === 0 ? 0 : Math.round(seen / opacity);
    }
  }
  return { ...small, pixels: result };
}

/** Decodes a picture, a video, or a folder of pictures in name order. */
async function readPictures(
  ctx: EngineContext,
  path: string,
  codecs: string[],
): Promise<Picture[]> {
  if ((await stat(path)).isDirectory()) {
    const names = (await readdir(path)).sort();
    const each = names.map((name) => readPictures(ctx, join(path, name), codecs));
    return (await Promise.all(each)).flat();
  }

  const probe = await run(ctx.ffprobePath, [
    ...["-v", "error", "-select_streams", "v:0", "-of", "json"],
    ...["-show_entries", "stream=codec_name,width,height", path],
  ]);
  const { codec_name: codec, width, height } = JSON.parse(probe.toString()).streams[0];
  expect(codecs).toContain(codec);

  // FFmpeg's own VP8 and VP9 decoders may drop transparency; these keep it.
  const decoder = { vp8: ["-c:v", "libvpx"], vp9: ["-c:v", "libvpx-vp9"] }[codec as string] ?? [];
  const decoded = await run(ctx.ffmpegPath, [
    ...["-v", "error", ...decoder, "-i", path],
    ...["-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"],
  ]);
  const bytes = width * height * 4;
  return Array.from({ length: decoded.length / bytes }, (_, at) => ({
    width,
    height,
    pixels: decoded.subarray(at * bytes, (at + 1) * bytes),
  }));
}

/** The frame rate a video file gives for itself. */
async function readFrameRate(ctx: EngineContext, path: string): Promise<number> {
  const probe = await run(ctx.ffprobePath, [
    ...["-v", "error", "-select_streams", "v:0", "-of", "json"],
    ...["-show_entries", "stream=r_frame_rate", path],
  ]);
  const [num, den] = JSON.parse(probe.toString()).streams[0].r_frame_rate.split("/");
  return num / den;
}

async function run(program: string, args: string[]): Promise<Buffer> {
  const { stdout } = await promisify(execFile)(program, args, {
    encoding: "buffer",
    maxBuffer: 512 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

async function fileList(folder: string): Promise<string[]> {
  return (await readdir(folder, { recursive: true })).sort();
}

async function cutFilesInHalf(folder: string): Promise<void> {
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const whole = await readFile(file);
    await writeFile(file, whole.subarray(0, whole.length / 2));
  }
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((done) => setTimeout(done, milliseconds));
}

// The project that most tests in a browser play, and what they ask of it.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { browserScript, testContext } from "@motionwright/engine-api/test-tools";
import { afterAll, afterEach, beforeAll, expect } from "vitest";
import { type Trouble, temporaryFolder } from "./browser.ts";
import { type Look, makeFootage, makeNoise, makePage, makeRender } from "./material.ts";
import { type Opened, openStage } from "./open.ts";
import type { Api, Sample } from "./page.ts";
import { clip, footage, graphic, music, project, track } from "./project.ts";

export const look: Look = { width: 640, height: 360, framesPerSecond: 30, seconds: 10 };
export const frames = look.framesPerSecond * look.seconds;

export const field = footage("field", frames);
export const title = graphic("title", frames);
export const song = music("music", 26 * 30);

export const page = "title/index.html";
/** The page `loops/index.html` stops for good at this frame, and `never/index.html` at the first. */
export const LOOPS_FROM = 100;
export const isAt = (preview: Api, frame: number, ...names: string[]) => {
  const shown = preview.shown();
  return names.every((name) => shown[name] === frame);
};

/** Where each file or page draws the number of its frame. */
export const ROWS: Record<string, number> = {
  "field.mp4": 0,
  [page]: 1,
  "title.webm": 1,
  "loops/index.html": 2,
};

/** What the stage told of problems so far, in order. */
export const told = (preview: Api) =>
  preview.events
    .filter(({ event }) => event === "problem")
    .map(({ payload }) => (payload as { message: string | null }).message);
export const toldTimes = (preview: Api, times: number) =>
  preview.events.filter(({ event }) => event === "problem").length >= times;

/** How many of the samples have a layer more than a frame from the playhead. */
export const off = (samples: Sample[]) =>
  samples.filter(({ clock, shown }) =>
    Object.values(shown).some((frame) => Math.abs(frame - clock) > 1),
  ).length;

/** A window that is drawn less often than this for a tenth of the time is on a slow computer. */
const ENOUGH_HZ = 20;
const SLOW_SHARE = 0.1;
/** How far a video may fall behind there. From three seconds on it jumps. */
const SLOW_LIMIT_SECONDS = 4;
/** On GitHub's Windows and Linux machines what users are promised is always asked for in full. */
const IS_ALWAYS_STRICT = Boolean(process.env.CI) && process.platform !== "darwin";

/** For how much of the time the window was drawn too seldom, from 0 to 1. */
export function slowShare(samples: readonly { at: number }[]): number {
  const [first, last] = [samples[0], samples.at(-1)];
  if (!first || !last) throw new Error("The stage did not play.");
  let late = 0;
  let before = first.at;
  for (const { at } of samples) {
    if (at - before > 1000 / ENOUGH_HZ) late += at - before;
    before = at;
  }
  return late / (last.at - first.at);
}

/**
 * Whether the computer kept up with the preview while these samples were taken: it may be drawn too
 * seldom for less than this share of the time.
 */
export function keptUp(samples: readonly { at: number }[], most = SLOW_SHARE): boolean {
  const share = slowShare(samples);
  if (IS_ALWAYS_STRICT || share < most) return true;
  const percent = Math.round(share * 100);
  console.warn(`This computer drew too slowly ${percent}% of the time, so less is asked of it.`);
  return false;
}

/**
 * At most `most` of the samples may have a layer that is off. A computer that is too slow has to
 * keep every layer moving, and not too far from the clock.
 */
export function expectOnTime(samples: Sample[], most: number): void {
  if (keptUp(samples)) {
    expect(off(samples)).toBeLessThan(most);
    return;
  }
  const limit = SLOW_LIMIT_SECONDS * look.framesPerSecond;
  for (const name of Object.keys(samples[0]?.shown ?? {})) {
    const places = samples.flatMap(({ clock, shown }) => {
      const frame = shown[name];
      return frame === undefined ? [] : [{ frame, off: Math.abs(frame - clock) }];
    });
    expect(new Set(places.map(({ frame }) => frame)).size, name).toBeGreaterThan(1);
    expect(Math.max(...places.map(({ off }) => off)), name).toBeLessThan(limit);
  }
}

/** Makes the files before the tests of a file, and closes what each of them has opened. */
export function useScene() {
  let folder = "";
  let remove = async () => {};
  beforeAll(async () => {
    ({ folder, remove } = await temporaryFolder());
    const { ffmpegPath } = testContext();
    const followPage = await browserScript("follow-page");
    await Promise.all([
      makeFootage(ffmpegPath, join(folder, "field.mp4"), look, 0),
      ...[24, 60].map((framesPerSecond) =>
        makeFootage(
          ffmpegPath,
          join(folder, `at-${framesPerSecond}.mp4`),
          { ...look, framesPerSecond },
          0,
        ),
      ),
      makeRender(ffmpegPath, join(folder, "title.webm"), look, 1),
      makePage(join(folder, "title"), look, 1, followPage),
      makePage(join(folder, "loops"), look, 2, followPage, LOOPS_FROM),
      makePage(join(folder, "never"), look, 2, followPage, 0),
      makeNoise(join(folder, "music.wav"), 26),
      writeFile(
        join(folder, "photo.svg"),
        `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#2f7f93"/></svg>`,
      ),
    ]);
  }, 120_000);
  afterAll(() => remove());

  let opened: Opened | undefined;
  afterEach(async () => {
    await opened?.close();
    opened = undefined;
  }, 60_000);
  /** A stage without a project. */
  const open = async (trouble?: Trouble, args?: string[]) => {
    await opened?.close();
    opened = undefined;
    const own = await openStage(folder, look, { trouble, args });
    opened = own;
    return {
      ...own,
      /** Waits until these are at a frame, and until a photograph shows it. */
      async untilSeen(frame: number, ...names: string[]) {
        await own.until(`frame ${frame} of ${names.join(" and ")}`, isAt, frame, ...names);
        const rows = names.map((name) => ROWS[name] ?? Number.NaN);
        const seen = () => own.photograph(...rows);
        try {
          await expect.poll(seen, { timeout: 30_000 }).toEqual(rows.map(() => frame));
        } catch (error) {
          if (error instanceof Error) error.message += `\n${await own.state()}`;
          throw error;
        }
      },
      /** Waits until the first piece of the music has been read. Sound that comes later starts later. */
      async untilSoundIsThere() {
        await own.until("the sound", () =>
          performance
            .getEntriesByType("resource")
            // An entry comes when the whole answer has.
            .some(({ name }) => name.endsWith("/music.wav")),
        );
        // What was read is taken apart in the same moment.
        await own.run((preview) => preview.watchFor(50));
      },
      /**
       * Pauses, and compares a recording with the music from this frame on. Answers with how many
       * seconds were heard from the right place, without a gap or a jump. A soft end may follow.
       * Sound that had yet to be loaded may come in up to `mostLate` seconds after the start.
       */
      async heardFrom(frame: number, mostLate = 0): Promise<number> {
        await own.run((preview) => preview.stage.pause());
        await own.until("a rest", (preview) => preview.output() === "suspended");
        const { shift, exact, rest } = await own.run(
          async (preview, url, sample) =>
            preview.compareRecording(await preview.samples(url), sample),
          `${own.server.address}/music.wav`,
          (frame / look.framesPerSecond) * 48_000,
        );
        // Its very first sample is silent, as it starts softly.
        expect(shift, "samples too early").toBeGreaterThanOrEqual(-1);
        expect(shift, "samples too late").toBeLessThanOrEqual(1 + mostLate * 48_000);
        expect(rest, "samples after a gap or a jump").toBeLessThan(0.03 * 48_000);
        return exact / 48_000;
      },
    };
  };

  return {
    open,
    /** Footage at the back, a graphic over it, and music. */
    async openAll(
      options: {
        liveGraphics?: boolean;
        rendered?: boolean;
        hasMusic?: boolean;
        hasPage?: boolean;
      } = {},
      trouble?: Trouble,
    ) {
      const { liveGraphics = true, rendered = false, hasMusic = true, hasPage = true } = options;
      const opened = await open(trouble);
      const { address } = opened.server;
      const state = project(look, {
        ...{ media: [field, song], graphics: [title] },
        tracks: [
          track("footage", clip(field)),
          track("graphics", clip(title)),
          ...(hasMusic ? [track("sound", clip(song, { length: frames }))] : []),
        ],
      });
      await opened.run(
        (preview, state, answers, options) => preview.open(state, answers, options),
        state,
        {
          views: { field: { videoUrl: `${address}/field.mp4` } },
          sounds: { music: `${address}/music.wav` },
          graphics: {
            title: {
              key: "first",
              liveUrl: hasPage ? opened.pageOf("title") : null,
              renderedUrl: rendered ? `${address}/title.webm` : null,
            },
          },
        },
        { liveGraphics },
      );
      return opened;
    },
  };
}

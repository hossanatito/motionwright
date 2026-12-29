// The project that most tests in a browser play, and what they ask of it.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { browserScript, testContext } from "@motionwright/engine-api/test-tools";
import { afterAll, afterEach, beforeAll } from "vitest";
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
export const isAt = (preview: Api, frame: number, ...names: string[]) => {
  const shown = preview.shown();
  return names.every((name) => shown[name] === frame);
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

/** Makes the files before the tests of a file, and closes what each of them has opened. */
export function useScene() {
  let folder = "";
  let remove = async () => {};
  beforeAll(async () => {
    ({ folder, remove } = await temporaryFolder());
    const { ffmpegPath } = testContext();
    const followPage = await browserScript("follow-page");
    await mkdir(join(folder, "title"));
    await Promise.all([
      makeFootage(ffmpegPath, join(folder, "field.mp4"), look, 0),
      makeRender(ffmpegPath, join(folder, "title.webm"), look, 1),
      makePage(join(folder, "title"), look, 1, followPage),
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
  });
  /** A stage without a project. */
  const open = async (trouble?: Trouble) => {
    opened = await openStage(folder, look, { trouble });
    return opened;
  };

  return {
    open,
    /** Footage at the back, a graphic over it, and music. */
    async openAll(
      options: { liveGraphics?: boolean; rendered?: boolean; hasMusic?: boolean } = {},
      trouble?: Trouble,
    ) {
      const { liveGraphics = true, rendered = false, hasMusic = true } = options;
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
              liveUrl: `${address}/title/index.html`,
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

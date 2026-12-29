// The preview in a real Chrome, with real videos, pages and sound.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { browserScript, testContext } from "@motionwright/engine-api/test-tools";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { temporaryFolder } from "./browser.ts";
import { type Look, makeFootage, makeNoise, makePage, makeRender } from "./material.ts";
import { type Opened, openStage } from "./open.ts";
import { clip, footage, graphic, music, project, track } from "./project.ts";

const look: Look = { width: 640, height: 360, framesPerSecond: 30, seconds: 10 };
const frames = look.framesPerSecond * look.seconds;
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
  ]);
}, 120_000);
afterAll(() => remove());

let opened: Opened | undefined;
afterEach(async () => {
  await opened?.close();
  opened = undefined;
});

const field = footage("field", frames);
const title = graphic("title", frames);
const song = music("music", 26 * 30);

/** Footage at the back, a graphic over it, and music. */
async function openAll(
  options: { liveGraphics?: boolean; rendered?: boolean; hasMusic?: boolean } = {},
) {
  const { liveGraphics = true, rendered = false, hasMusic = true } = options;
  opened = await openStage(folder, look);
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
}
const page = "title/index.html";
const isAt = (preview: import("./page.ts").Api, frame: number, ...names: string[]) => {
  const shown = preview.shown();
  return names.every((name) => shown[name] === frame);
};

describe("while it stands still", () => {
  test("every layer shows exactly the frame of the playhead", async () => {
    const { run, until, photograph } = await openAll();
    for (const frame of [0, 1, 137, 136, 299, 0]) {
      await run((preview, frame) => preview.stage.seek(frame), frame);
      await until(`frame ${frame}`, isAt, frame, "field.mp4", page);
      expect(await photograph(0, 1)).toEqual([frame, frame]);
    }
  });

  test("only the last of many quick steps counts", async () => {
    const { run, until, photograph } = await openAll();
    await run((preview) => {
      for (let frame = 0; frame < 200; frame += 3) preview.stage.seek(frame);
      preview.stage.seek(77);
    });
    await until("frame 77", isAt, 77, "field.mp4", page);
    expect(await photograph(0, 1)).toEqual([77, 77]);
  });
});

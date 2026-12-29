// The preview in a real Chrome, with real videos, pages and sound.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { browserScript, testContext } from "@motionwright/engine-api/test-tools";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { temporaryFolder } from "./browser.ts";
import { type Look, makeFootage, makeNoise, makePage, makeRender } from "./material.ts";
import { type Opened, openStage } from "./open.ts";
import type { Api, Clip, Sample } from "./page.ts";
import { clip, footage, graphic, music, project, track } from "./project.ts";

// A busy computer takes its time to start Chrome.
vi.setConfig({ testTimeout: 60_000 });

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
const isAt = (preview: Api, frame: number, ...names: string[]) => {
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

/** What the stage told of problems so far, in order. */
const told = (preview: Api) =>
  preview.events
    .filter(({ event }) => event === "problem")
    .map(({ payload }) => (payload as { message: string | null }).message);
const toldTimes = (preview: Api, times: number) =>
  preview.events.filter(({ event }) => event === "problem").length >= times;

/** How many of the samples have a layer more than a frame from the playhead. */
const off = (samples: Sample[]) =>
  samples.filter(({ clock, shown }) =>
    Object.values(shown).some((frame) => Math.abs(frame - clock) > 1),
  ).length;

describe("while it plays", () => {
  test.each([
    { liveGraphics: true, rendered: false },
    { liveGraphics: true, rendered: true },
    { liveGraphics: false, rendered: true },
  ])("all layers move with the clock ($liveGraphics, $rendered)", async (options) => {
    const { run, until } = await openAll(options);
    const names = ["field.mp4", options.rendered ? "title.webm" : page];
    await until("the first frame", isAt, 0, ...names);
    await run((preview) => preview.stage.play());
    await run((preview) => preview.watch(1500));
    const samples = await run((preview) => preview.watch(3000));
    expect(Object.keys(samples[0]?.shown ?? {}).sort()).toEqual([...names].sort());
    expect(samples.at(-1)?.clock).toBeGreaterThan(100);
    // This computer may be busy. How smooth it is on a quiet one is for `measure.ts`.
    expect(off(samples)).toBeLessThan(samples.length / 5);
  });

  test("it stops on the last frame, with every layer on it", async () => {
    const { run, until, photograph } = await openAll();
    await run((preview) => {
      preview.stage.seek(270);
      preview.stage.play();
    });
    await until("the end", (preview) => !preview.stage.playing);
    expect(await run((preview) => preview.stage.frame)).toBe(299);
    await until("the last frame", isAt, 299, "field.mp4", page);
    expect(await photograph(0, 1)).toEqual([299, 299]);
  });

  test("a click elsewhere goes on from there", async () => {
    const { run, until } = await openAll();
    await run((preview) => preview.stage.play());
    await run((preview) => preview.watch(500));
    await run((preview) => preview.stage.seek(200));
    await until("the new place", (preview) => {
      const { "field.mp4": frame = 0 } = preview.shown();
      return frame > 200 && Math.abs(frame - preview.stage.frame) <= 1;
    });
  });
});

describe("a graphic", () => {
  const render = (preview: Api, url: string, key: string) =>
    preview.send("rendered", { graphicId: "title", key, url });
  const shows = (preview: Api, name: string) => name in preview.shown();

  test("plays live until it is rendered, and is swapped once it stands still", async () => {
    const { run, until, photograph, server } = await openAll();
    await until("the page", isAt, 0, page);
    await run((preview) => preview.stage.play());
    await run((preview) => preview.watch(300));
    await run(render, `${server.address}/title.webm`, "first");
    const samples = await run((preview) => preview.watch(1200));
    expect(samples.every(({ shown }) => page in shown && !("title.webm" in shown))).toBe(true);
    await run((preview) => preview.stage.pause());
    await until("the render", shows, "title.webm");
    const frame = await run((preview) => preview.stage.frame);
    await until("its frame", isAt, frame, "title.webm", "field.mp4");
    expect(await photograph(0, 1)).toEqual([frame, frame]);
    // The page is gone, so it takes no more time.
    expect(await run(() => document.querySelectorAll("iframe").length)).toBe(0);
  });

  test("stands still until it is rendered when graphics may not play live", async () => {
    const { run, until, server } = await openAll({ liveGraphics: false });
    await until("the page", isAt, 0, page);
    await run((preview) => preview.stage.play());
    await until("the still", isAt, 150, page);
    const samples = await run((preview) => preview.watch(700));
    expect(new Set(samples.map(({ shown }) => shown[page]))).toEqual(new Set([150]));
    await run(render, `${server.address}/title.webm`, "first");
    // It is not moving, so there is no need to wait.
    await until("the render", shows, "title.webm");
    expect(await run((preview) => preview.stage.playing)).toBe(true);
    await run((preview) => preview.stage.pause());
    const frame = await run((preview) => preview.stage.frame);
    await until("the frame", isAt, frame, "title.webm");
  });

  test("ignores the render of an older look, and keeps one that comes too early", async () => {
    const { run, until, server } = await openAll();
    await until("the page", isAt, 0, page);
    await run(render, `${server.address}/title.webm`, "older");
    await run((preview) => preview.watchFor(300));
    expect(await run(shows, page)).toBe(true);
    // Its settings change, and its render is done before the app has answered.
    await run((preview, url) => {
      const { graphics: before } = preview.answers;
      const newer = { ...before.title, key: "second" } as never;
      preview.answer({ graphics: { title: newer } });
      preview.beforeAnswer = () =>
        preview.send("rendered", { graphicId: "title", key: "second", url });
      const state = structuredClone(preview.state);
      for (const one of state.graphics) one.length = 200;
      preview.set(state);
    }, `${server.address}/title.webm`);
    await until("the render", shows, "title.webm");
  });

  test("says what its page says is wrong until it is ready again, and the rest plays", async () => {
    const { run, until } = await openAll();
    await until("the page", isAt, 0, page);
    const say = (preview: Api, message: Record<string, unknown>) => {
      const source = document.querySelector("iframe")?.contentWindow;
      dispatchEvent(new MessageEvent("message", { source, data: { mw: 1, ...message } }));
      void preview;
    };
    await run(say, { type: "problem", message: "The picture is missing" });
    const words = "This graphic has a problem: The picture is missing";
    await until("the words", (preview, words) => preview.words().includes(words), words);
    await run((preview) => preview.stage.play());
    const samples = await run((preview) => preview.watch(1000));
    expect(new Set(samples.map(({ shown }) => shown["field.mp4"])).size).toBeGreaterThan(10);
    expect(await run((preview) => preview.words())).toEqual([words]);
    await run(say, { type: "ready", length: 300 });
    await until("no more words", (preview) => preview.words().length === 0);
    await until("the end of the problem", toldTimes, 2);
    expect(await run(told)).toEqual([words, null]);
  });

  test("tells of a failed render once, and that it is over when a render succeeds", async () => {
    const { run, until, server } = await openAll();
    await until("the page", isAt, 0, page);
    const reason = "This graphic could not be rendered.";
    const fail = (preview: Api, reason: string) =>
      preview.send("failed", { graphicId: "title", key: "first", reason });
    await run(fail, reason);
    await run(fail, reason);
    await until("the words", (preview, reason) => preview.words().includes(reason), reason);
    // It is still there when the project changes in another way, or plays past it.
    await run((preview) => preview.set({ ...preview.state, revision: 2 }));
    await run((preview) => preview.watchFor(600));
    expect(await run(told)).toEqual([reason]);
    await run(render, `${server.address}/title.webm`, "first");
    await until("the render", shows, "title.webm");
    await until("the end of the problem", toldTimes, 2);
    expect(await run(told)).toEqual([reason, null]);
  });

  test("that could not be prepared is asked for again when its render comes after all", async () => {
    const { run, until, server } = await openAll();
    const title = await run((preview) => preview.answers.graphics.title);
    await run((preview) => {
      preview.answer({ graphics: { title: { error: "The helper is not running." } } });
      const state = structuredClone(preview.state);
      for (const one of state.graphics) one.length = 200;
      preview.set(state);
    });
    await until("the problem", toldTimes, 1);
    // The screens have asked the app themselves, which then sends this.
    await run((preview, title) => preview.answer({ graphics: { title } }), {
      ...title,
      key: "third",
      renderedUrl: `${server.address}/title.webm`,
    } as never);
    await run(render, `${server.address}/title.webm`, "third");
    await until("the end of the problem", toldTimes, 2);
    expect(await run(told)).toEqual(["The helper is not running.", null]);
  });
});

test("clips that begin together are loaded one after the other, and in time", async () => {
  opened = await openStage(folder, look);
  const { run, until, server } = opened;
  const names = ["one", "two", "three", "four"];
  const media = names.map((name) => footage(name, frames));
  const state = project(look, {
    media: [field, ...media],
    tracks: [
      track("footage", clip(field)),
      ...media.map((item) => track("footage", clip(item, { start: 100, length: 100 }))),
    ],
  });
  const url = (name: string) => ({ videoUrl: `${server.address}/field.mp4?${name}` });
  const views = Object.fromEntries(["field", ...names].map((name) => [name, url(name)]));
  await run(
    (preview, state, answers) => preview.open(state, answers, { liveGraphics: true }),
    ...([state, { views, sounds: {}, graphics: {} }] as const),
  );
  await until("the first frame", isAt, 0, "field.mp4");
  const counts = await run(async (preview) => {
    const counts: number[] = [];
    preview.stage.play();
    while (preview.stage.frame < 100) {
      await new Promise(requestAnimationFrame);
      const videos = [...document.querySelectorAll<HTMLVideoElement>("#stage video")];
      counts.push(videos.filter(({ src }) => src !== "").length);
    }
    return counts;
  });
  const steps = counts.map((count, index) => count - (counts[index - 1] ?? count));
  expect(Math.max(...steps)).toBe(1);
  expect(counts.at(-1)).toBe(5);
});

describe("what cannot be shown", () => {
  test("is named on the stage, and the rest still plays", async () => {
    opened = await openStage(folder, look);
    const { run, until, server } = opened;
    const [gone, bad] = [footage("gone", frames), footage("bad", frames)];
    const broken = graphic("broken", frames);
    const state = project(look, {
      ...{ media: [field, gone, bad], graphics: [broken] },
      tracks: [
        track("footage", clip(field)),
        track("footage", clip(gone)),
        track("footage", clip(bad)),
        track("graphics", clip(broken)),
      ],
    });
    await run(
      (preview, state, answers) => preview.open(state, answers, { liveGraphics: true }),
      state,
      {
        views: {
          field: { videoUrl: `${server.address}/field.mp4` },
          gone: { error: "The file gone.mp4 is missing from the project." },
          bad: { videoUrl: `${server.address}/music.wav` },
        },
        sounds: {},
        graphics: { broken: { error: "This graphic cannot be read." } },
      },
    );
    const expected = [
      "The file gone.mp4 is missing from the project.",
      "This file cannot be shown in the preview.",
      "This graphic cannot be read.",
    ];
    await until("the words", (preview) => preview.words().length === 3);
    expect(await run((preview) => preview.words())).toEqual(expected);
    await run((preview) => preview.stage.play());
    const samples = await run((preview) => preview.watch(1000));
    expect(new Set(samples.map(({ shown }) => shown["field.mp4"])).size).toBeGreaterThan(10);
    await run((preview) => preview.stage.pause());
    expect((await run(told)).sort()).toEqual([...expected].sort());

    // The file is back.
    await run((preview, videoUrl) => {
      const { gone: _, ...views } = preview.answers.views;
      preview.answer({ views: { ...views, gone: { videoUrl } } });
      preview.send("viewChanged", { mediaId: "gone" });
    }, `${server.address}/field.mp4`);
    await until("the end of its problem", toldTimes, 4);
    expect((await run(told)).at(-1)).toBe(null);
    expect(await run((preview) => preview.words())).toEqual(expected.slice(1));
  });

  test("is not said of a clip that has only just been loaded or come back to", async () => {
    opened = await openStage(folder, look);
    const { run, until, server } = opened;
    const [early, late] = [footage("early", frames), footage("late", frames)];
    const state = project(look, {
      media: [early, late],
      tracks: [track("footage", clip(early), clip(late, { start: 400 }))],
    });
    const views = {
      early: { videoUrl: `${server.address}/field.mp4` },
      late: { videoUrl: `${server.address}/field.mp4?late` },
    };
    await run(
      (preview, state, answers) => preview.open(state, answers, { liveGraphics: true }),
      state,
      { views, sounds: {}, graphics: {} },
    );
    await until("the first frame", isAt, 0, "field.mp4");
    // By now a video would be called lost that had been waited for since the beginning.
    await run((preview) => preview.stage.play());
    await until("the end of the clip", (preview) => preview.stage.frame > 315);
    await run((preview) => preview.stage.pause());
    await run((preview) => preview.stage.seek(20));
    await until("the first clip again", isAt, 20, "field.mp4");
    await run((preview) => preview.stage.seek(600));
    await until("the second clip", isAt, 200, "field.mp4");
    expect(await run(told)).toEqual([]);
  });

  test("is not said while the user drags the playhead on and on", async () => {
    const { run, until } = await openAll();
    await until("the first frame", isAt, 0, "field.mp4", page);
    await run(async (preview) => {
      for (const start = performance.now(); performance.now() - start < 9000; ) {
        preview.stage.seek(Math.floor(performance.now() / 10) % 300);
        await new Promise(requestAnimationFrame);
      }
      preview.stage.seek(7);
    });
    await until("frame 7", isAt, 7, "field.mp4", page);
    expect(await run(told)).toEqual([]);
    expect(await run((preview) => preview.videosOf("field.mp4"))).toBe(1);
  });

  test("is still remembered when the playhead comes back to it, until it can be shown", async () => {
    opened = await openStage(folder, look);
    const { run, until, server } = opened;
    const state = project(look, {
      ...{ media: [field], graphics: [] },
      tracks: [
        track("footage", clip(field, { length: 30 }), clip(field, { start: 200, length: 60 })),
      ],
    });
    const message = "The file field.mp4 is missing from the project.";
    await run(
      (preview, state, answers) => preview.open(state, answers, { liveGraphics: true }),
      state,
      {
        ...{ views: { field: { error: message } }, sounds: {}, graphics: {} },
      },
    );
    await until("the problem", toldTimes, 1);
    await run((preview) => preview.stage.seek(120));
    await run((preview) => preview.watchFor(400));
    await run((preview) => preview.stage.seek(0));
    await run((preview) => preview.watchFor(600));
    expect(await run(told)).toEqual([message]);
    await run((preview) => preview.stage.seek(120));
    await run((preview) => preview.watchFor(400));
    await run((preview, videoUrl) => {
      preview.answer({ views: { field: { videoUrl } } });
      preview.stage.seek(0);
    }, `${server.address}/field.mp4`);
    await until("the end of the problem", toldTimes, 2);
    expect(await run(told)).toEqual([message, null]);
  });

  test("tells of a sound that cannot be played, and when it can", async () => {
    const { run, until, server } = await openAll();
    await run((preview) => {
      preview.answer({ sounds: { music: { error: "There is no room for this sound." } } });
      const state = structuredClone(preview.state);
      for (const { clips } of state.project.tracks.slice(2))
        for (const one of clips) one.speedPercent = 50;
      preview.set(state);
    });
    await until("the problem", toldTimes, 1);
    await run((preview, music) => {
      preview.answer({ sounds: { music } });
      preview.send("viewChanged", { mediaId: "music" });
    }, `${server.address}/music.wav`);
    await until("the end of the problem", toldTimes, 2);
    expect(await run(told)).toEqual(["There is no room for this sound.", null]);
  });
});

describe("footage that stands still while it should play", () => {
  /** Plays, and holds the video still for so long behind the stage's back. */
  async function stop(ms: number) {
    const { run, until } = await openAll();
    await until("the first frame", isAt, 0, "field.mp4");
    await run((preview) => preview.stage.play());
    await run((preview) => preview.watch(1200));
    const before = await run((preview) => preview.sound());
    await run((preview, ms) => preview.hold("field.mp4", ms), ms);
    const samples = await run((preview) => preview.watch(6500));
    return { samples, before, after: await run((preview) => preview.sound()) };
  }

  test.each([120, 700, 1500, 3000])(
    "for %d ms is back on time, and the sound never stops",
    async (ms) => {
      const { samples, before, after } = await stop(ms);
      const last = samples.slice(-40);
      expect(off(last)).toBeLessThan(10);
      // Nothing was started, stopped or left out.
      expect(after.started).toBe(before.started);
      expect(after.stopped).toBe(before.stopped);
      const [first, final] = [samples[0], samples.at(-1)] as [Sample, Sample];
      const played = ((final.clock - first.clock) / 30) * 1000;
      expect(Math.abs(played - (final.at - first.at))).toBeLessThan(150);
    },
    30_000,
  );

  test("for good gets a new video, which plays", async () => {
    const { run, until } = await openAll({ hasMusic: false });
    await until("the first frame", isAt, 0, "field.mp4");
    await run((preview) => preview.stage.play());
    await run((preview) => preview.watch(500));
    await run((preview) => preview.hold("field.mp4", Number.POSITIVE_INFINITY));
    await until("a new one", (preview) => preview.videosOf("field.mp4") === 2);
    await until("the clock's frame", (preview) => {
      const { "field.mp4": frame = 0 } = preview.shown();
      return preview.stage.playing && Math.abs(frame - preview.stage.frame) <= 1;
    });
    expect(await run((preview) => preview.words())).toEqual([]);
  });
});

test("footage that nothing can get going is named, and the sound goes on", async () => {
  opened = await openStage(folder, look);
  const { run, until, server } = opened;
  const long = footage("field", 26 * 30);
  const state = project(look, {
    media: [long, song],
    tracks: [track("footage", clip(long)), track("sound", clip(song))],
  });
  await run(
    (preview, state, answers) => preview.open(state, answers, { liveGraphics: true }),
    state,
    {
      views: { field: { videoUrl: `${server.address}/field.mp4` } },
      sounds: { music: `${server.address}/music.wav` },
      graphics: {},
    },
  );
  await until("the first frame", isAt, 0, "field.mp4");
  await run((preview) => preview.holdAll());
  await run((preview) => preview.stage.play());
  await until("the words", (preview) => preview.words().length === 1);
  expect(await run((preview) => preview.words())).toEqual([
    "This video keeps stopping in the preview. It goes on as soon as it can.",
  ]);
  const { started, stopped } = await run((preview) => preview.sound());
  expect(started).toBeGreaterThan(0);
  expect(stopped).toBe(0);
  await run((preview) => preview.letGo());
  await until("no more words", (preview) => preview.words().length === 0);
  await until("the end of the problem", toldTimes, 2);
  expect(await run(told)).toEqual([
    "This video keeps stopping in the preview. It goes on as soon as it can.",
    null,
  ]);
});

describe("the sound", () => {
  const second = 48_000;
  const compare = (
    heard: Float32Array,
    file: Float32Array,
    at: number,
    from: number,
    count: number,
  ) => {
    let worst = 0;
    for (let n = 0; n < count; n++) {
      worst = Math.max(worst, Math.abs((heard[at + n] ?? 9) - (file[from + n] ?? 0)));
    }
    return worst;
  };
  const listen = async (own: Partial<Clip>, from: number, seconds: number, others: Clip[] = []) => {
    opened = await openStage(folder, look);
    const { run, server } = opened;
    const one = clip(song, own);
    const url = `${server.address}/music.wav`;
    const heard = await run(
      async (preview, url, one, track, from, seconds) => {
        const [left] = await preview.render(url, one, track, from, seconds);
        return Array.from(left);
      },
      ...([url, one, [one, ...others], from, seconds] as const),
    );
    const file = await run(async (preview, url) => Array.from(await preview.samples(url)), url);
    return { heard: Float32Array.from(heard), file: Float32Array.from(file) };
  };

  test("goes over the joints of its pieces without a single wrong sample", async () => {
    // From 7.3 seconds of the file to 25.3: two joints.
    const { heard, file } = await listen({ start: 30, trimStart: 219, length: 540 }, 1, 19);
    expect(compare(heard, file, second / 8, 7.3 * second, 18 * second)).toBeLessThan(1e-6);
    // Silent before and after.
    expect(heard.slice(0, second / 8).every((value) => value === 0)).toBe(true);
    expect(heard.slice(second / 8 + 18 * second).every((value) => value === 0)).toBe(true);
  });

  test("starts softly in the middle of a clip, and right after that is exact", async () => {
    const { heard, file } = await listen({ length: 780 }, 9, 3);
    const soft = 0.005 * second;
    expect(Math.abs(heard[second / 8] ?? 1)).toBeLessThan(0.01);
    const rest = compare(heard, file, second / 8 + soft + 1, 9 * second + soft + 1, 2.8 * second);
    expect(rest).toBeLessThan(1e-6);
  });

  test("fades as the project format says, and mixes with the clip it overlaps", async () => {
    const transitionIn = { matte: "matte", length: 30 };
    const own = { start: 0, length: 90, fadeIn: 30, volumePercent: 50 };
    const next = clip(song, { start: 60, length: 90, transitionIn });
    const { heard, file } = await listen(own, 0, 3.5, [next]);
    const share = (at: number) => {
      const from = Math.round(at * second);
      const [sum, whole] = [0, 0].map((_, which) => {
        let total = 0;
        for (let n = 0; n < 240; n++) {
          total += Math.abs((which === 0 ? heard[second / 8 + from + n] : file[from + n]) ?? 0);
        }
        return total;
      }) as [number, number];
      return sum / whole;
    };
    expect(share(0.25)).toBeCloseTo(0.125, 2);
    expect(share(0.75)).toBeCloseTo(0.375, 2);
    expect(share(1.5)).toBeCloseTo(0.5, 2);
    expect(share(2.25)).toBeCloseTo(0.375, 2);
    expect(share(2.75)).toBeCloseTo(0.125, 2);
  });
});

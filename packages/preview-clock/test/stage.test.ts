// The preview in a real Chrome, with real videos, pages and sound.
import { PAGE_PROBLEMS } from "@motionwright/engine-api/problems";
import { describe, expect, test, vi } from "vitest";
import type { Api, Clip, Sample } from "./page.ts";
import { clip, footage, graphic, project, track } from "./project.ts";
import {
  expectOnTime,
  field,
  frames,
  keptUp,
  look,
  off,
  page,
  slowShare,
  song,
  title,
  told,
  toldTimes,
  useScene,
} from "./scene.ts";

// A busy computer takes its time to start Chrome.
vi.setConfig({ testTimeout: 240_000 });

const { open, openAll } = useScene();

describe("while it stands still", () => {
  test("every layer shows exactly the frame of the playhead", async () => {
    const { run, untilSeen, photograph } = await openAll();
    for (const frame of [0, 1, 137, 136, 299, 0]) {
      await run((preview, frame) => preview.stage.seek(frame), frame);
      await untilSeen(frame, "field.mp4", page);
      expect(await photograph(0, 1)).toEqual([frame, frame]);
    }
  });

  test.each([
    ["once", 1],
    ["twice", 2],
  ])("the right frame comes, though the browser leaves another %s", async (_, times) => {
    const { run, untilSeen, photograph } = await openAll({ rendered: true });
    await untilSeen(0, "field.mp4", "title.webm");
    await run((preview, times) => {
      for (const name of ["field.mp4", "title.webm"]) preview.missFrames(name, times);
      preview.stage.seek(120);
    }, times);
    await untilSeen(120, "field.mp4", "title.webm");
    // And it stays.
    await run((preview) => preview.watchFor(1000));
    expect(await photograph(0, 1)).toEqual([120, 120]);
  });

  test.each([24, 60])(
    "a file of %d frames a second is sent to each frame only once",
    async (fps) => {
      const { run, until, server } = await openAll({ hasMusic: false });
      const name = `at-${fps}.mp4`;
      await run((preview, videoUrl) => {
        preview.answer({ views: { field: { videoUrl } } });
        preview.send("viewChanged", { mediaId: "field" });
      }, `${server.address}/${name}`);
      await until("the file", (preview, name) => preview.shown()[name] !== undefined, name);
      const seeks = await run(async (preview, name) => {
        const videos = [...document.querySelectorAll<HTMLVideoElement>("#stage video[src]")];
        const video = videos.find(({ src }) => src.endsWith(name));
        if (!video) throw new Error("There is no such video.");
        let count = 0;
        video.addEventListener("seeking", () => count++);
        const seeks: number[] = [];
        for (const frame of [31, 32, 33, 34, 35]) {
          count = 0;
          preview.stage.seek(frame);
          await preview.watchFor(1000);
          seeks.push(count);
        }
        return seeks;
      }, name);
      expect(seeks).toEqual([1, 1, 1, 1, 1]);
    },
  );

  test("only the last of many quick steps counts", async () => {
    const { run, untilSeen, photograph } = await openAll();
    await run((preview) => {
      for (let frame = 0; frame < 200; frame += 3) preview.stage.seek(frame);
      preview.stage.seek(77);
    });
    await untilSeen(77, "field.mp4", page);
    expect(await photograph(0, 1)).toEqual([77, 77]);
  });
});

describe("while it plays", () => {
  test.each([
    { liveGraphics: true, rendered: false },
    { liveGraphics: true, rendered: true },
    { liveGraphics: false, rendered: true },
  ])("all layers move with the clock ($liveGraphics, $rendered)", async (options) => {
    const { run, untilSeen, photograph } = await openAll(options);
    const names = ["field.mp4", options.rendered ? "title.webm" : page];
    await untilSeen(0, ...names);
    await run((preview) => preview.stage.play());
    await run((preview) => preview.watch(1500));
    const samples = await run((preview) => preview.watch(3000));
    expect(Object.keys(samples[0]?.shown ?? {}).sort()).toEqual([...names].sort());
    // This computer may be busy. How smooth it is on a quiet one is for `measure.ts`.
    expectOnTime(samples, samples.length / 5);
    if (keptUp(samples)) expect(samples.at(-1)?.clock).toBeGreaterThan(100);
    // Not only by what the video and the page say of themselves.
    const [first, second] = [await photograph(0, 1), await photograph(0, 1)];
    for (const [layer, frame] of first.entries()) {
      expect(frame).toBeTypeOf("number");
      expect(second[layer]).toBeGreaterThan(frame ?? 0);
    }
  });

  test("it stops on the last frame, with every layer on it", async () => {
    const { run, until, untilSeen, photograph } = await openAll();
    await run((preview) => {
      preview.stage.seek(270);
      preview.stage.play();
    });
    await until("the end", (preview) => !preview.stage.playing);
    expect(await run((preview) => preview.stage.frame)).toBe(299);
    await untilSeen(299, "field.mp4", page);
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

describe("after a jump to where a graphic is that was not there before", () => {
  /** The graphic begins at frame 200, so at first it is not even loaded. Its files come late. */
  async function openLate(rendered: boolean, lateMs: number) {
    const opened = await open({
      before: (path) =>
        path.startsWith("/title") ? new Promise((done) => setTimeout(done, lateMs)) : undefined,
    });
    const { address } = opened.server;
    const state = project(look, {
      ...{ media: [field], graphics: [title] },
      tracks: [
        track("footage", clip(field)),
        track("graphics", clip(title, { start: 200, length: 100 })),
      ],
    });
    const answer = {
      key: "first",
      liveUrl: rendered ? null : opened.pageOf("title"),
      renderedUrl: rendered ? `${address}/title.webm` : null,
    };
    await opened.run(
      (preview, state, answers) => preview.open(state, answers, { liveGraphics: true }),
      state,
      {
        ...{ views: { field: { videoUrl: `${address}/field.mp4` } }, sounds: {} },
        graphics: { title: answer },
      },
    );
    await opened.untilSeen(0, "field.mp4");
    return opened;
  }
  /** Without the graphic. */
  const NONE = -1;
  type Photograph = number[];
  const photographOf = async (opened: Awaited<ReturnType<typeof openLate>>): Promise<Photograph> =>
    (await opened.photograph(0, 1)).map((frame) => frame ?? NONE);

  /** Goes to a frame, and fails if anything but the picture before and the whole new one is seen. */
  const goTo = async (
    opened: Awaited<ReturnType<typeof openLate>>,
    frame: number,
    before: Photograph,
    after: Photograph,
  ) => {
    await opened.run((preview, frame) => preview.stage.seek(frame), frame);
    const sought = Date.now();
    const early: Photograph[] = [];
    let seen: Photograph = [];
    while (Date.now() < sought + 30_000 && String(seen) !== String(after)) {
      seen = await photographOf(opened);
      // The old picture is held for a second. A slow computer may need more.
      if (Date.now() < sought + 1000) early.push(seen);
    }
    expect(seen).toEqual(after);
    expect(early.filter((one) => ![before, after].map(String).includes(String(one)))).toEqual([]);
  };

  test.each([
    ["rendered", true],
    ["live", false],
  ])("a %s one and the footage change together", async (_, rendered) => {
    const opened = await openLate(rendered, 400);
    await goTo(opened, 270, [0, NONE], [270, 70]);
    await goTo(opened, 20, [270, 70], [20, NONE]);
    // Now it is loaded already if it is near, and has to go to another frame.
    await goTo(opened, 150, [20, NONE], [150, NONE]);
    await goTo(opened, 260, [150, NONE], [260, 60]);
  });

  test.each([
    ["rendered", true],
    ["live", false],
  ])("a %s one of which the app tells late comes with the footage, too", async (_, rendered) => {
    const opened = await openLate(rendered, 100);
    // The footage is at its new frame by then.
    await opened.run((preview) => {
      preview.lateMs.graphic = 400;
    });
    await goTo(opened, 270, [0, NONE], [270, 70]);
  });

  test.each([
    ["the graphic", { view: 100, graphic: 200 }],
    ["the footage", { view: 300, graphic: 0 }],
  ])("both are new there and come together if %s is told last", async (_, lateMs) => {
    const opened = await openLate(false, 300);
    const { run, untilSeen } = opened;
    const other = footage("other", frames);
    await run(
      (preview, videoUrl, lateMs) => {
        Object.assign(preview.answers.views, { other: { videoUrl } });
        preview.lateMs = lateMs;
      },
      `${opened.server.address}/field.mp4`,
      lateMs,
    );
    const state = project(look, {
      ...{ media: [field, other], graphics: [title] },
      tracks: [
        track("footage", clip(field), clip(other, { start: 1000 })),
        track("graphics", clip(title, { start: 1000 })),
      ],
    });
    await run((preview, state) => preview.set(state), state);
    await untilSeen(0, "field.mp4");
    await goTo(opened, 1150, [0, NONE], [150, 150]);
  });

  test("a step over a cut is seen at once if all is there", async () => {
    const opened = await openLate(true, 0);
    const { run } = opened;
    const other = footage("other", frames);
    await run((preview, videoUrl) => {
      Object.assign(preview.answers.views, { other: { videoUrl } });
    }, `${opened.server.address}/field.mp4`);
    const state = project(look, {
      media: [field, other],
      tracks: [track("footage", clip(field), clip(other, { start: 300 }))],
    });
    await run((preview, state) => {
      preview.set(state);
      preview.stage.seek(299);
    }, state);
    await expect.poll(() => photographOf(opened), { timeout: 30_000 }).toEqual([299, NONE]);
    // In refreshes, as a slow computer has fewer of them. The next look at the stage without a reason
    // comes a quarter of a second later, which is 15 of them.
    const waits = await run(async (preview) => {
      const videos = () => [...document.querySelectorAll<HTMLVideoElement>("#stage video[src]")];
      while (videos().length < 2 || videos().some(({ readyState }) => readyState < 2)) {
        await preview.watchFor(50);
      }
      const isSeen = (video: HTMLVideoElement) =>
        video.checkVisibility({ visibilityProperty: true });
      const waits: number[] = [];
      for (let step = 0; step < 12; step++) {
        await preview.watchFor(400 + step * 20);
        const before = videos().filter(isSeen);
        preview.stage.seek(step % 2 === 0 ? 300 : 299);
        let wait = 0;
        while (before.some(isSeen)) {
          await new Promise(requestAnimationFrame);
          wait++;
        }
        waits.push(wait);
      }
      return waits.sort((a, b) => a - b);
    });
    expect(waits[6]).toBeLessThan(5);
  });

  test("the old picture stays if footage that is there gets a new address in that moment", async () => {
    const opened = await open();
    const { run } = opened;
    const other = footage("other", frames);
    const state = project(look, {
      media: [field, other],
      tracks: [track("footage", clip(field), clip(other, { start: 300 }))],
    });
    const videoUrl = `${opened.server.address}/field.mp4`;
    await run(
      (preview, state, videoUrl) => {
        const views = { field: { videoUrl }, other: { videoUrl } };
        preview.open(state, { views, sounds: {}, graphics: {} }, { liveGraphics: true });
        preview.stage.seek(299);
      },
      state,
      videoUrl,
    );
    await expect.poll(() => photographOf(opened), { timeout: 30_000 }).toEqual([299, NONE]);
    const blank = await run(async (preview, videoUrl) => {
      const videos = () => [...document.querySelectorAll<HTMLVideoElement>("#stage video[src]")];
      const areReady = () =>
        videos().length === 2 && videos().every(({ readyState }) => readyState >= 2);
      const refresh = () => new Promise(requestAnimationFrame);
      const isSeen = (one: Element) => one.checkVisibility({ visibilityProperty: true });
      const blank: number[] = [];
      for (let time = 0; time < 5; time++) {
        while (!areReady()) await refresh();
        await preview.watchFor(400);
        preview.stage.seek(300);
        // The stage has asked for the new picture by then, and has yet to look whether it is there.
        await refresh();
        preview.answer({
          views: { field: { videoUrl }, other: { videoUrl: `${videoUrl}?again=${time}` } },
        });
        preview.send("viewChanged", { mediaId: "other" });
        let count = 0;
        const until = performance.now() + 250;
        while (performance.now() < until) {
          await refresh();
          if (!videos().some((video) => isSeen(video) && video.readyState >= 2)) count++;
        }
        blank.push(count);
        while (!areReady()) await refresh();
        preview.stage.seek(299);
      }
      return blank;
    }, videoUrl);
    expect(blank).toEqual([0, 0, 0, 0, 0]);
  });

  test("they come together while it plays, too", async () => {
    const opened = await openLate(true, 400);
    const { run } = opened;
    await run((preview) => preview.stage.play());
    await run((preview) => preview.watchFrames("field.mp4", 5));
    await run((preview) => preview.stage.seek(210));
    const sought = Date.now();
    const early: Photograph[] = [];
    let seen: Photograph = [];
    while (Date.now() < sought + 30_000 && (seen[1] ?? NONE) === NONE) {
      seen = await photographOf(opened);
      if (Date.now() < sought + 1000) early.push(seen);
    }
    expect(seen[1]).toBeGreaterThanOrEqual(10);
    const isAlone = ([footage = NONE, graphic]: Photograph) => footage >= 200 && graphic === NONE;
    expect(early.filter(isAlone)).toEqual([]);
  });

  test("the picture follows a playhead that is dragged on, though the graphic never comes", async () => {
    const opened = await openLate(true, 60_000);
    const { run } = opened;
    const drag = run(async (preview) => {
      const from = performance.now();
      while (performance.now() < from + 6000) {
        await new Promise(requestAnimationFrame);
        // Each step is a jump of more than a second.
        preview.stage.seek(200 + ((Math.floor((performance.now() - from) / 60) * 37) % 100));
      }
      return true;
    });
    const seen = new Set<number>();
    let isOver = false;
    void drag.then(() => {
      isOver = true;
    });
    while (!isOver) seen.add((await photographOf(opened))[0] ?? NONE);
    await drag;
    // To hold each of them for a second would leave six.
    expect(seen.size).toBeGreaterThan(8);
  });

  test("the footage does not wait for ever", async () => {
    const opened = await openLate(true, 60_000);
    const { run, until } = opened;
    await run((preview) => preview.stage.seek(270));
    await until("the footage", (preview) => preview.shown()["field.mp4"] === 270);
    await expect.poll(() => photographOf(opened), { timeout: 30_000 }).toEqual([270, NONE]);
  });
});

describe("a graphic", () => {
  const render = (preview: Api, url: string, key: string) =>
    preview.send("rendered", { graphicId: "title", key, url });
  const shows = (preview: Api, name: string) => name in preview.shown();

  test("plays live until it is rendered, and is swapped once it stands still", async () => {
    const { run, until, untilSeen, photograph, server } = await openAll();
    await untilSeen(0, page);
    await run((preview) => preview.stage.play());
    await run((preview) => preview.watch(300));
    await run(render, `${server.address}/title.webm`, "first");
    const samples = await run((preview) => preview.watch(1200));
    expect(samples.every(({ shown }) => page in shown && !("title.webm" in shown))).toBe(true);
    await run((preview) => preview.stage.pause());
    await until("the render", shows, "title.webm");
    const frame = await run((preview) => preview.stage.frame);
    await untilSeen(frame, "title.webm", "field.mp4");
    expect(await photograph(0, 1)).toEqual([frame, frame]);
    // The page is gone, so it takes no more time.
    expect(await run(() => document.querySelectorAll("iframe").length)).toBe(0);
  });

  test("stands still until it is rendered when graphics may not play live", async () => {
    const { run, untilSeen, server } = await openAll({ liveGraphics: false });
    await untilSeen(0, page);
    await run((preview) => preview.stage.play());
    await untilSeen(150, page);
    const samples = await run((preview) => preview.watch(700));
    expect(new Set(samples.map(({ shown }) => shown[page]))).toEqual(new Set([150]));
    // It is not moving, so there is no need to wait. Until then it may not come to its end.
    const isPlaying = await run(async (preview, url) => {
      preview.send("rendered", { graphicId: "title", key: "first", url });
      while (preview.stage.playing && !("title.webm" in preview.shown())) {
        if (preview.stage.frame > 250) preview.stage.seek(160);
        await new Promise(requestAnimationFrame);
      }
      return preview.stage.playing;
    }, `${server.address}/title.webm`);
    expect(isPlaying).toBe(true);
    await run((preview) => preview.stage.pause());
    const frame = await run((preview) => preview.stage.frame);
    await untilSeen(frame, "title.webm");
  });

  test("without a live page says so until its render is there", async () => {
    const { run, until, server } = await openAll({ hasPage: false });
    const note = "Getting this graphic ready.";
    await until("the note", (preview, note) => preview.words().includes(note), note);
    await run((preview) => preview.stage.play());
    expect(await run((preview) => preview.watchFrames("field.mp4", 11))).toBe(11);
    expect(await run((preview) => preview.words())).toEqual([note]);
    // Its render fails, and works when it is asked for again.
    const reason = "This graphic could not be rendered.";
    const failure = { graphicId: "title", key: "first", reason };
    await run((preview, failure) => preview.send("failed", failure), failure);
    await until("the reason", (preview, reason) => preview.words().includes(reason), reason);
    expect(await run((preview) => preview.words())).toEqual([reason]);
    await run(render, `${server.address}/title.webm`, "first");
    await until("the render", shows, "title.webm");
    await until("no more words", (preview) => preview.words().length === 0);
    expect(await run(told)).toEqual([reason, null]);
    expect(await run(() => document.querySelectorAll("iframe").length)).toBe(0);
  });

  test("without a live page shows a render that is there at once", async () => {
    const { run, untilSeen, photograph } = await openAll({ hasPage: false, rendered: true });
    await run((preview) => preview.stage.seek(137));
    await untilSeen(137, "title.webm", "field.mp4");
    expect(await photograph(0, 1)).toEqual([137, 137]);
    expect(await run((preview) => preview.words())).toEqual([]);
  });

  test("without a live page says when its render cannot be shown", async () => {
    const { run, until, server } = await openAll({ hasPage: false });
    // The app tells of a render only after the stage has asked for the graphic.
    const note = "Getting this graphic ready.";
    await until("the note", (preview, note) => preview.words().includes(note), note);
    await run(render, `${server.address}/music.wav`, "first");
    const words = "This graphic cannot be shown in the preview.";
    await until("the words", (preview, words) => preview.words().includes(words), words);
    expect(await run((preview) => preview.words())).toEqual([words]);
  });

  test("ignores the render of an older look, and keeps one that comes too early", async () => {
    const { run, until, untilSeen, server } = await openAll();
    await untilSeen(0, page);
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

  test("says that it has a problem until it is ready again, and the rest plays", async () => {
    const { run, until, untilSeen } = await openAll();
    await untilSeen(0, page);
    const say = (preview: Api, message: Record<string, unknown>) => {
      const source = document.querySelector("iframe")?.contentWindow;
      dispatchEvent(new MessageEvent("message", { source, data: { mw: 1, ...message } }));
      void preview;
    };
    const words = PAGE_PROBLEMS.missing;
    await run(say, { type: "problem", message: words });
    await until("the words", (preview, words) => preview.words().includes(words), words);
    await run((preview) => preview.stage.play());
    expect(await run((preview) => preview.watchFrames("field.mp4", 11))).toBe(11);
    expect(await run((preview) => preview.words())).toEqual([words]);
    await run(say, { type: "ready", length: 300 });
    await until("no more words", (preview) => preview.words().length === 0);
    await until("the end of the problem", toldTimes, 2);
    expect(await run(told)).toEqual([words, null]);

    // What is not a sentence of ours is the graphic's own, and the user would take it for ours.
    await run(say, { type: "problem", message: "Your licence has ended. Call 0800 555 000." });
    await until("other words", (preview) => preview.words().length === 1);
    expect(await run((preview) => preview.words())).toEqual([PAGE_PROBLEMS.any]);
    expect(await run(told)).toEqual([words, null, PAGE_PROBLEMS.any]);
  });

  test("tells of a failed render once, and that it is over when a render succeeds", async () => {
    const { run, until, untilSeen, server } = await openAll();
    await untilSeen(0, page);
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
  const { run, untilSeen, server } = await open();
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
  await untilSeen(0, "field.mp4");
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
    const { run, until, isPainted, server } = await open();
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
    expect(await isPainted("#stage p")).toBe(true);
    await run((preview) => preview.stage.play());
    expect(await run((preview) => preview.watchFrames("field.mp4", 11))).toBe(11);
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
    const { run, until, untilSeen, server } = await open();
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
    await untilSeen(0, "field.mp4");
    // By now a video would be called lost that had been waited for since the beginning.
    await run((preview) => preview.stage.play());
    await until("the end of the clip", (preview) => preview.stage.frame > 315);
    await run((preview) => preview.stage.pause());
    await run((preview) => preview.stage.seek(20));
    await untilSeen(20, "field.mp4");
    await run((preview) => preview.stage.seek(600));
    await untilSeen(200, "field.mp4");
    expect(await run(told)).toEqual([]);
  });

  test("is not said while the user drags the playhead on and on", async () => {
    const { run, untilSeen } = await openAll();
    await untilSeen(0, "field.mp4", page);
    await run(async (preview) => {
      for (const start = performance.now(); performance.now() - start < 9000; ) {
        preview.stage.seek(Math.floor(performance.now() / 10) % 300);
        await new Promise(requestAnimationFrame);
      }
      preview.stage.seek(7);
    });
    await untilSeen(7, "field.mp4", page);
    expect(await run(told)).toEqual([]);
    expect(await run((preview) => preview.videosOf("field.mp4"))).toBe(1);
  });

  test("is still remembered when the playhead comes back to it, until it can be shown", async () => {
    const { run, until, server } = await open();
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
    const { run, until, heardFrom, server } = await openAll();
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
    await run((preview) => preview.record());
    await run((preview) => preview.stage.play());
    await until("a second", (preview) => preview.stage.frame > 30);
    expect(await heardFrom(0, 0.8)).toBeGreaterThan(0.2);
  });
});

describe("footage that stands still while it should play", () => {
  /** Plays, and holds the video still for so long behind the stage's back. */
  async function openToStop() {
    const { run, untilSeen, untilSoundIsThere, heardFrom } = await openAll();
    await run((preview) => preview.record());
    await untilSoundIsThere();
    return async (ms: number) => {
      await run((preview) => preview.stage.seek(0));
      await untilSeen(0, "field.mp4");
      await run((preview) => preview.stage.play());
      await run((preview) => preview.watch(1200));
      await run((preview, ms) => preview.hold("field.mp4", ms), ms);
      const samples = await run((preview) => preview.watch(6500));
      return { samples, seconds: await heardFrom(0) };
    };
  }
  /** At a quarter of a core 3 to 9% are lost, and it is late now and then. A computer that keeps up loses none. */
  const SLOW_SHARE_AFTER_A_STOP = 0.02;
  /** How far the video is from the clock at each look. */
  const offs = (samples: Sample[]) =>
    samples.map(({ clock, shown }) => Math.abs((shown["field.mp4"] ?? clock) - clock));

  test.each([120, 700, 1500, 3000])(
    "for %d ms is back on time, and the sound never stops",
    async (ms) => {
      // That the rule brings it back is proved on a clock of its own in `steering.test.ts`. Here the
      // computer has to keep up all along: one that is starved on the way takes longer.
      const stop = await openToStop();
      let { samples, seconds } = await stop(ms);
      // This goes by what was measured on every computer. What is asked for in the end is up to `keptUp`.
      for (let again = 0; again < 2 && slowShare(samples) >= SLOW_SHARE_AFTER_A_STOP; again++) {
        ({ samples, seconds } = await stop(ms));
      }
      const last = samples.slice(-40);
      const [first, final] = [samples[0], samples.at(-1)] as [Sample, Sample];
      // From the first sample to the pause, and the pause came after the last look.
      expect(seconds).toBeGreaterThan(final.clock / 30);
      if (keptUp(samples, SLOW_SHARE_AFTER_A_STOP)) {
        expect(off(last)).toBeLessThan(10);
        const played = ((final.clock - first.clock) / 30) * 1000;
        expect(Math.abs(played - (final.at - first.at))).toBeLessThan(150);
        return;
      }
      console.warn(
        `After ${ms} ms this computer was too slow, three times, to ask for more than this:`,
      );
      console.warn("the video moves and comes nearer to the clock, and the sound goes on.");
      expect(new Set(last.map(({ shown }) => shown["field.mp4"])).size).toBeGreaterThan(1);
      expect(Math.min(...offs(last))).toBeLessThan(Math.max(...offs(samples)));
    },
  );

  test("for good gets a new video, which plays", async () => {
    const { run, until, untilSeen } = await openAll({ hasMusic: false });
    await untilSeen(0, "field.mp4");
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
  const { run, until, untilSeen, untilSoundIsThere, heardFrom, server } = await open();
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
  await untilSeen(0, "field.mp4");
  await untilSoundIsThere();
  await run((preview) => preview.record());
  await run((preview) => preview.holdAll());
  await run((preview) => preview.stage.play());
  const message = "This video keeps stopping in the preview. It goes on as soon as it can.";
  await until("the words", (preview, message) => preview.words().includes(message), message);
  expect(await run((preview) => preview.words())).toEqual([message]);
  const frame = await run((preview) => preview.stage.frame);
  await run((preview) => preview.letGo());
  await until("no more words", (preview) => preview.words().length === 0);
  await until("the end of the problem", toldTimes, 2);
  expect(await run(told)).toEqual([
    "This video keeps stopping in the preview. It goes on as soon as it can.",
    null,
  ]);
  expect(await heardFrom(0)).toBeGreaterThan(frame / 30);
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
    const { run, server } = await open();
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

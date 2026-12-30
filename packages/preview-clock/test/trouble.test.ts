// What the preview does when something goes wrong, in a real Chrome.
import { describe, expect, test, vi } from "vitest";
import { MOST_PAGES } from "../src/pages.ts";
import { stripAt } from "./material.ts";
import type { Api, Look } from "./page.ts";
import { clip, footage, graphic, project, track } from "./project.ts";
import {
  expectOnTime,
  field,
  isAt,
  keptUp,
  look,
  page,
  ROWS,
  title,
  told,
  toldTimes,
  useScene,
} from "./scene.ts";

// A busy computer takes its time to start Chrome, and to load a video anew.
vi.setConfig({ testTimeout: 240_000 });

const { open, openAll } = useScene();

const strip = stripAt(look, 0);
/** Far more than a slow computer is behind, and far less than the file's first frame would be. */
const NEAR = 20;

describe("a video that comes in the place of another", () => {
  /** Every file comes late, so that whatever is shown too early is there to be seen. */
  const slow = {
    before: (path: string) =>
      path.endsWith(".mp4") ? new Promise<void>((done) => setTimeout(done, 200)) : undefined,
  };
  const isNear = ({ clock, seen }: Look) => seen !== null && Math.abs(seen - clock) <= NEAR;

  test("is seen only when it is where the clock is, and the last picture stays till then", async () => {
    const { run, untilSeen } = await openAll({ hasMusic: false }, slow);
    await untilSeen(0, "field.mp4");
    await run((preview) => preview.stage.play());
    // On a slow computer the first video may have been replaced already by the time it is seen.
    const before = await run(
      (preview, strip) => preview.lookAt("field.mp4", strip, ({ seen }) => (seen ?? 0) > 20),
      strip,
    );
    const { made: many = 0 } = before.at(-1) ?? {};
    await run((preview) => preview.hold("field.mp4", Number.POSITIVE_INFINITY));
    const looks = await run(
      (preview, strip, many) =>
        preview.lookAt("field.mp4", strip, ({ clock, seen, made }) => {
          return made > many && seen !== null && seen > 100 && clock - seen < 20;
        }),
      ...([strip, many] as const),
    );
    const renewed = looks.filter(({ made }) => made > many);
    const kept = renewed[0]?.seen ?? null;
    expect(kept).toBeGreaterThan(20);
    expect(renewed.filter((one) => one.seen !== kept && !isNear(one))).toEqual([]);
    // A computer that is too slow may not get there before the end.
    if (keptUp(looks)) expect(looks.at(-1)).toSatisfy(isNear);
  });

  // A video that is on its way to another place still shows its old picture, but gives none.
  test.each([
    ["it stands still", false],
    ["it plays", true],
  ])(
    "leaves the last picture if the old one starved on its way, while %s",
    async (_, isPlaying) => {
      // Only the beginning of the file ever comes.
      const most = 64 * 1024;
      const before = (path: string, start: number) =>
        path.endsWith(".mp4") && start >= most ? new Promise<void>(() => {}) : undefined;
      const { run, until, untilSeen, photograph } = await openAll(
        { hasMusic: false },
        { before, most },
      );
      await untilSeen(0, "field.mp4");
      await run((preview, isPlaying) => {
        preview.stage.seek(290);
        if (isPlaying) preview.stage.play();
      }, isPlaying);
      await until("another video", (preview) => preview.videosOf("field.mp4") > 1);
      expect(await photograph(ROWS["field.mp4"] ?? 0)).toEqual([0]);
    },
  );

  // Such a pause also tells that the window was hidden, where nothing is a video's fault.
  test("also comes when the computer stands still for two seconds now and then", async () => {
    const { run, until, untilSeen } = await openAll({ hasMusic: false });
    await untilSeen(0, "field.mp4");
    await run((preview) => {
      preview.stage.play();
      preview.hold("field.mp4", Number.POSITIVE_INFINITY);
      const standStill = () => {
        for (const end = performance.now() + 2000; performance.now() < end; );
      };
      setInterval(standStill, 5000);
    });
    await until("a new one", (preview) => preview.videosOf("field.mp4") > 1);
  });

  test("leaves the very last picture, not one from before that", async () => {
    // The end of the file never comes. It has 300 frames.
    const before = (path: string, start: number, size: number) =>
      path.endsWith(".mp4") && start > size * 0.7 ? new Promise<void>(() => {}) : undefined;
    const { run, until, untilSeen, photograph } = await openAll(
      { hasMusic: false },
      { before, most: 16 * 1024 },
    );
    await untilSeen(0, "field.mp4");
    // Without the graphic, for which the old picture would be held.
    await run((preview) => {
      const state = structuredClone(preview.state);
      for (const track of state.project.tracks.slice(1)) track.clips = [];
      preview.set(state);
    });
    // All within the half second after the first picture.
    await run(async (preview) => {
      preview.stage.seek(100);
      while (preview.shown()["field.mp4"] !== 100) await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      preview.stage.seek(295);
    });
    await until("another video", (preview) => preview.videosOf("field.mp4") > 1);
    expect(await photograph(ROWS["field.mp4"] ?? 0)).toEqual([100]);
  });

  test("is seen while the playhead is dragged on and on into its clip", async () => {
    const { run, until, photograph } = await openAll({ hasMusic: false });
    // Too far away to be loaded.
    await run((preview) => {
      const state = structuredClone(preview.state);
      const [footage, graphics] = state.project.tracks;
      if (graphics) graphics.clips = [];
      for (const one of footage?.clips ?? []) one.start = 600;
      preview.set(state);
    });
    await until("an empty stage", () => !document.querySelector("#stage video[src]"));
    let isOver = false;
    const drag = run(async (preview) => {
      for (const end = performance.now() + 4000; performance.now() < end; ) {
        await new Promise(requestAnimationFrame);
        preview.stage.seek(Math.max(620, (preview.stage.frame + 1) % 880));
      }
    }).then(() => {
      isOver = true;
    });
    const seen = new Set<number>();
    while (!isOver) {
      const [frame] = await photograph(ROWS["field.mp4"] ?? 0);
      // The first frame of the file is not in the part that it is dragged over.
      if (!isOver && typeof frame === "number") seen.add(frame);
    }
    await drag;
    expect([...seen].filter((frame) => frame < 20)).toEqual([]);
    expect(seen.size).toBeGreaterThan(3);
  });

  test("is seen at once when a clip comes back while it plays", async () => {
    const { run, untilSeen } = await openAll({ hasMusic: false });
    await untilSeen(0, "field.mp4");
    const [blank, looks] = await run(async (preview, strip) => {
      const whole = structuredClone(preview.state);
      const without = structuredClone(preview.state);
      for (const track of without.project.tracks.slice(0, 1)) track.clips = [];
      preview.stage.play();
      const blank: number[] = [];
      const looks: Look[] = [];
      let sum = 0;
      for (const _ of [1, 2, 3, 4, 5]) {
        preview.set(without);
        await preview.watchFor(500);
        // The user takes the deletion back.
        const from = performance.now();
        preview.set(whole);
        const own = await preview.lookAt("field.mp4", strip, ({ seen }) => seen !== null);
        // As if there was nothing between the rounds.
        looks.push(...own.map((look) => ({ ...look, at: look.at - from + sum })));
        blank.push(performance.now() - from);
        sum += performance.now() - from;
      }
      return [blank.sort((a, b) => a - b), looks] as const;
    }, strip);
    expect(looks.filter((one) => one.seen !== null && !isNear(one))).toEqual([]);
    if (keptUp(looks)) expect(blank[2]).toBeLessThan(250);
  });

  test("shows nothing before that if there was no picture yet", async () => {
    const { run, untilSeen } = await openAll({ hasMusic: false }, slow);
    await untilSeen(0, "field.mp4");
    await run((preview) => {
      const whole = structuredClone(preview.state);
      const without = structuredClone(preview.state);
      for (const track of without.project.tracks.slice(0, 1)) track.clips = [];
      preview.set(without);
      preview.stage.seek(60);
      preview.stage.play();
      // The user takes the deletion back while it plays.
      setTimeout(() => preview.set(whole), 500);
    });
    const looks = await run(
      (preview, strip) =>
        preview.lookAt("field.mp4", strip, ({ clock, seen }) => {
          return seen !== null && seen > 60 && clock - seen < 20;
        }),
      strip,
    );
    expect(looks.filter((one) => one.seen !== null && !isNear(one))).toEqual([]);
    expect(looks.at(-1)).toSatisfy(isNear);
  });
});

const isWithClock = (preview: Api, ...names: string[]) => {
  const shown = preview.shown();
  return names.every((name) => Math.abs((shown[name] ?? -99) - preview.stage.frame) <= 2);
};

describe("a window that nobody sees", () => {
  test("gives no false alarms, however long, and all goes on when it is seen again", async () => {
    const { run, until, untilSeen, hide } = await openAll({ hasMusic: false });
    await untilSeen(0, "field.mp4", page);
    // A minute of it, so that it is still playing in the end.
    await run((preview) => {
      const state = structuredClone(preview.state);
      for (const { clips } of state.project.tracks) for (const one of clips) one.speedPercent = 10;
      for (const { clips } of state.project.tracks) for (const one of clips) one.length = 1800;
      preview.set(state);
      preview.stage.play();
    });
    const isSeen = (preview: Api) =>
      Object.values(preview.shown()).every((frame) => {
        return Math.abs(frame - preview.stage.frame / 10) <= 2;
      });
    await until("the start", isSeen);
    const show = await hide();
    // Longer than each of the limits after which something is said or done.
    const from = await run((preview) => preview.stage.frame);
    await until("15 seconds", (preview, from) => preview.stage.frame > from + 450, from);
    expect(await run(told)).toEqual([]);
    await show();
    await until("all of it again", isSeen);
    expect(await run(told)).toEqual([]);
    expect(await run((preview) => preview.words())).toEqual([]);
    expect(await run((preview) => preview.videosOf("field.mp4"))).toBe(1);
  });

  test("does not put off the rescue of a video that came meanwhile", async () => {
    const { run, until, untilSeen, hide, server } = await openAll({ hasMusic: false });
    await untilSeen(0, "field.mp4");
    // Its second half is a clip of its own, on a file of its own.
    await run((preview, address) => {
      const state = structuredClone(preview.state);
      const [footage, graphics] = state.project.tracks;
      const [first] = footage?.clips ?? [];
      const [file] = state.project.media;
      if (!footage || !graphics || !first || !file) throw new Error("The project is another one.");
      state.project.media.push({ ...file, id: "second" });
      graphics.clips = [];
      const source = { type: "media", mediaId: "second" } as const;
      footage.clips = [
        { ...first, length: 270 },
        { ...first, id: "second", source, start: 270, length: 2700, speedPercent: 10 },
      ];
      const { views } = preview.answers;
      preview.answer({
        views: { ...views, second: { videoUrl: `${address}/field.mp4?second` } },
      });
      preview.set(state);
      preview.stage.play();
    }, server.address);
    const show = await hide();
    const isThere = (preview: Api, frame: number) => preview.stage.frame > frame;
    await until("the end of the first clip", isThere, 240);
    await run((preview) => preview.holdAll());
    await until("some of the second clip", isThere, 330);
    const made = await run((preview) => preview.named.length);
    const from = Date.now();
    await show();
    await until("a new video", (preview, made) => preview.named.length > made, made);
    // It takes five seconds. With the absence added to a time within it, it took fourteen.
    expect(Date.now() - from).toBeLessThan(10_000);
  });

  test("while it stands still is no reason for alarm either", async () => {
    let hold: Promise<void> | undefined;
    let letGo = () => {};
    const before = (path: string) => (path.endsWith(".mp4") ? hold : undefined);
    const { run, untilSeen, hide } = await openAll({ hasMusic: false }, { before });
    await untilSeen(0, "field.mp4", page);
    // It is hidden before the next frame has come.
    hold = new Promise((done) => {
      letGo = done;
    });
    await run((preview) => preview.stage.seek(290));
    const show = await hide();
    await run((preview) => preview.watchFor(10_000));
    letGo();
    await show();
    await untilSeen(290, "field.mp4", page);
    expect(await run(told)).toEqual([]);
  });
});

describe("a file that cannot be read for a while", () => {
  const message = "This file cannot be shown in the preview.";
  const isTold = (preview: Api, message: string) => preview.words().includes(message);

  /** Refuses the footage for as long as it is wanted. */
  function refusing() {
    const trouble = { isOn: true, times: 0 };
    const before = (path: string) => {
      if (!path.endsWith(".mp4") || !trouble.isOn) return undefined;
      trouble.times++;
      return "refuse" as const;
    };
    return { trouble, before };
  }

  test("once is not worth a word", async () => {
    const { trouble, before } = refusing();
    const { run, untilSeen } = await openAll({ hasMusic: false }, { before });
    await vi.waitUntil(() => trouble.times > 0, 60_000);
    trouble.isOn = false;
    await untilSeen(0, "field.mp4");
    expect(await run(told)).toEqual([]);
  });

  test.each([
    ["it stands still", false],
    ["it plays", true],
  ])("is told of while %s, and shown as soon as it is back", async (_, isPlaying) => {
    const { trouble, before } = refusing();
    const { run, until, untilSeen } = await openAll({ hasMusic: false }, { before });
    if (isPlaying) await run((preview) => preview.stage.play());
    await until("the words", isTold, message);
    expect(await run(told)).toEqual([message]);
    trouble.isOn = false;
    if (isPlaying) await until("the picture", isWithClock, "field.mp4");
    else await untilSeen(0, "field.mp4");
    await until("the end of the problem", toldTimes, 2);
    expect(await run(told)).toEqual([message, null]);
    expect(await run((preview) => preview.words())).toEqual([]);
  });

  test("is no longer waited for once its clip is far away", async () => {
    const { trouble, before } = refusing();
    const { run, until } = await openAll({ hasMusic: false }, { before });
    await until("the words", isTold, message);
    await run((preview) => preview.stage.seek(5000));
    await until("nothing", () => document.querySelectorAll("#stage video[src]").length === 0);
    const { times } = trouble;
    await run((preview) => preview.watchFor(5000));
    expect(trouble.times).toBe(times);
  });

  test("holds for a picture too", async () => {
    const { trouble, before } = refusing();
    const { run, until, isPainted, server } = await open({
      before: (path) => before(path.replace(".svg", ".mp4")),
    });
    const photo = { ...footage("photo", 300), kind: "image" } as const;
    const state = project(look, { media: [photo], tracks: [track("footage", clip(photo))] });
    await run(
      (preview, state, answers) => preview.open(state, answers, { liveGraphics: true }),
      state,
      {
        ...{ sounds: {}, graphics: {} },
        views: { photo: { pictureUrl: `${server.address}/photo.svg` } },
      },
    );
    await until("the words", isTold, message);
    trouble.isOn = false;
    await until("no words", (preview) => preview.words().length === 0);
    expect(await isPainted("#stage img")).toBe(true);
  });
});

describe("a graphic that never ends drawing", () => {
  /** Graphics that play live, all at once. */
  const openLive = (...names: string[]) => openLiveIn([], "", ...names);

  /** The same in a Chrome that is started with these switches. `search` ends the pages' addresses. */
  async function openLiveIn(args: string[], search: string, ...names: string[]) {
    const opened = await open(undefined, args);
    const all = names.map((name) => (name === "title" ? title : graphic(name, 300)));
    const clips = all.map((one) => clip(one));
    const state = project(look, {
      ...{ media: [], graphics: all },
      tracks: clips.map((one) => track("graphics", one)),
    });
    const live = (name: string) => {
      return { key: name, liveUrl: opened.pageOf(name) + search, renderedUrl: null };
    };
    const graphics = Object.fromEntries(names.map((name) => [name, live(name)]));
    await opened.run(
      (preview, state, answers) => preview.open(state, answers, { liveGraphics: true }),
      ...([state, { views: {}, sounds: {}, graphics }] as const),
    );
    return { ...opened, clips };
  }

  const STOPPED = "This graphic has stopped.";
  const hasStopped = (preview: Api, words: string) => preview.words().includes(words);
  const isLoaded = (_: Api, url: string) =>
    [...document.querySelectorAll("iframe")].some(({ src }) => src === url);

  test("is stopped and named, and the others go on all the time", async () => {
    // The first to be loaded, and the first to be asked for each frame.
    const { run, until, untilSeen, server, clips } = await openLive("loops", "title");
    await untilSeen(0, page, "loops/index.html");
    const asked = Date.now();
    await run((preview) => preview.stage.seek(120));
    await untilSeen(120, page);
    await run((preview) => preview.stage.seek(125));
    await untilSeen(125, page);
    // They did not have to wait until it was found out.
    expect(await run((preview) => preview.words())).toEqual([]);
    await until("the words", hasStopped, STOPPED);
    // Two tries of five seconds, a second between them, and the time that a slow computer takes to load.
    expect(Date.now() - asked).toBeLessThan(20_000);
    expect(await run((preview) => preview.words())).toEqual([STOPPED]);
    await run((preview) => preview.stage.seek(130));
    await untilSeen(130, page);
    const events = await run((preview) =>
      preview.events.filter(({ event }) => event === "problem"),
    );
    expect(events.map(({ payload }) => payload)).toEqual([
      { clipId: clips[0]?.id, message: STOPPED },
    ]);

    // Its render ends the problem.
    const event = { graphicId: "loops", key: "loops", url: `${server.address}/title.webm` };
    await run((preview, event) => preview.send("rendered", event), event);
    await untilSeen(130, page, "title.webm");
    await until("the end of the problem", toldTimes, 2);
    expect(await run((preview) => preview.words())).toEqual([]);
  });

  test("is stopped too when it never drew anything", async () => {
    const { run, until, untilSeen } = await openLive("never", "title");
    await until("a word", (preview) => preview.words().length > 0);
    expect(await run((preview) => preview.words())).toEqual(["Getting this graphic ready."]);
    await run((preview) => preview.stage.seek(7));
    await untilSeen(7, page);
    await until("the words", hasStopped, STOPPED);
    expect(await run((preview) => preview.words())).toEqual([STOPPED]);
    await run((preview) => preview.stage.play());
    expect(await run((preview) => preview.watchFrames("title/index.html", 11))).toBe(11);
  });

  test("is stopped and named when it is alone, and is loaded only once more", async () => {
    const { run, until, untilSeen, gone, busyPages } = await openLive("loops");
    await untilSeen(0, "loops/index.html");
    await run((preview) => preview.stage.seek(120));
    await until("the words", hasStopped, STOPPED);
    const frames = () => document.querySelectorAll("#stage iframe").length;
    expect(await run(frames)).toBe(0);
    // Its clip goes, and comes back.
    await run((preview) => preview.stage.seek(5000));
    await until("no words", (preview) => preview.words().length === 0);
    await run((preview) => preview.stage.seek(3));
    await until("the words again", hasStopped, STOPPED);
    expect(await run(frames)).toBe(0);
    expect(gone.map(({ isEmpty }) => isEmpty)).toEqual([true, true]);
    expect(await busyPages()).toBe(0);
  });

  test.each([
    ["the project stands still", false],
    ["it plays", true],
  ])("is not one that was only held up while %s", async (_, isPlaying) => {
    const { run, until, untilSeen, gone } = await openLive("title");
    await untilSeen(0, page);
    await run((preview, isPlaying) => {
      preview.holdUp("title", 8000);
      if (isPlaying) preview.stage.play();
      else preview.stage.seek(120);
    }, isPlaying);
    await until("the end of its first try", () => document.querySelector("#stage iframe") === null);
    const isThere = (preview: Api, page: string) =>
      Math.abs((preview.shown()[page] ?? -99) - preview.stage.frame) <= 2;
    await until("its picture again", isThere, page);
    expect(gone).toHaveLength(1);
    expect(await run((preview) => preview.words())).toEqual([]);
    expect(await run(told)).toEqual([]);
  });

  const coming = () =>
    (window as unknown as { seen: { early: number; looks: number; emptyBeforeNote: number[] } })
      .seen;

  test("is not seen on its second try before it has drawn the right frame", async () => {
    const { run, until, untilSeen } = await openLiveIn([], "?late", "title");
    await untilSeen(0, page);
    await run((preview) => {
      preview.watchComing();
      preview.holdUp("title", 8000);
      preview.stage.seek(120);
    });
    await until("the end of its first try", () => document.querySelector("#stage iframe") === null);
    await untilSeen(120, page);
    const { early, looks, emptyBeforeNote } = await run(coming);
    expect(looks).toBeGreaterThan(20);
    expect(early).toBe(0);
    // Nor is there a note for a moment when it is given up.
    expect(Math.min(...emptyBeforeNote, 9999)).toBeGreaterThan(1900);
  });

  test("shares its two tries with the other clips of the same graphic", async () => {
    const opened = await open();
    const { run, until, pageOf } = opened;
    const state = project(look, {
      ...{ media: [], graphics: [title] },
      tracks: [track("graphics", clip(title)), track("graphics", clip(title))],
    });
    const answer = { key: "title", liveUrl: pageOf("title"), renderedUrl: null };
    await run(
      (preview, state, answers) => preview.open(state, answers, { liveGraphics: true }),
      ...([state, { views: {}, sounds: {}, graphics: { title: answer } }] as const),
    );
    const areSeen = (_: Api, count: number) => {
      const frames = [...document.querySelectorAll("#stage iframe")];
      const isSeen = (one: Element) => one.checkVisibility({ opacityProperty: true });
      return frames.length === count && frames.every(isSeen);
    };
    await until("both", areSeen, 2);
    await run((preview) => {
      preview.holdUp("title", 8000);
      preview.stage.seek(120);
    });
    await until("the end of their first try", areSeen, 0);
    await until("both again", areSeen, 2);
    await until("the frame", isAt, 120, page);
    await run((preview) => preview.stage.seek(5000));
    await run((preview) => preview.watchFor(500));
    await run((preview) => preview.stage.seek(30));
    await until("both after a jump", areSeen, 2);
    await until("the next frame", isAt, 30, page);
    expect(await run((preview) => preview.words())).toEqual([]);
    expect(await run(told)).toEqual([]);
  });

  test("is stopped as fast when another clip shows an earlier part of it", async () => {
    const opened = await open();
    const { run, until, untilSeen, pageOf, busyPages } = opened;
    const loops = graphic("loops", 300);
    const state = project(look, {
      ...{ media: [], graphics: [loops] },
      // The second one stands ready at its first frame, and owes nothing.
      tracks: [
        track("graphics", clip(loops, { length: 130 }), clip(loops, { start: 130, length: 50 })),
      ],
    });
    const answer = { key: "loops", liveUrl: pageOf("loops"), renderedUrl: null };
    await run(
      (preview, state, answers) => preview.open(state, answers, { liveGraphics: true }),
      ...([state, { views: {}, sounds: {}, graphics: { loops: answer } }] as const),
    );
    await untilSeen(0, "loops/index.html");
    await run((preview) => preview.stage.seek(90));
    await until("both", () => document.querySelectorAll("#stage iframe").length === 2);
    // Both have the same name, so only a photograph tells which frame is on the screen.
    const seen = () => opened.photograph(ROWS["loops/index.html"] ?? 0);
    await expect.poll(seen, { timeout: 30_000 }).toEqual([90]);
    await run((preview) => preview.watchFor(500));
    const asked = Date.now();
    await run((preview) => preview.stage.seek(120));
    await until("the words", hasStopped, STOPPED);
    expect(Date.now() - asked).toBeLessThan(20_000);
    expect(await run((preview) => preview.words())).toEqual([STOPPED]);
    expect(await run(() => document.querySelectorAll("iframe").length)).toBe(0);
    expect(await busyPages()).toBe(0);
  });

  test("is not one that did not start only once", async () => {
    const LATER = 101_000;
    let times = 0;
    const { run, until, pageOf } = await open({
      // The first try never gets its page, and nor do those after the second.
      before: (path) =>
        path === "/title/index.html" && times++ !== 1 ? new Promise(() => {}) : undefined,
    });
    const state = project(look, {
      ...{ media: [], graphics: [title] },
      tracks: [track("graphics", clip(title))],
    });
    const openWith = async (key: string) => {
      const liveUrl = pageOf("title").replace("title.", `${key}.`);
      await run(
        (preview, state, answers) => {
          if (preview.state) preview.stage.close();
          preview.open(state, answers, { liveGraphics: true });
        },
        ...([
          state,
          { views: {}, sounds: {}, graphics: { title: { key, liveUrl, renderedUrl: null } } },
        ] as const),
      );
      await until("its frame", isLoaded, liveUrl);
      return liveUrl;
    };
    await openWith("a");
    await run((preview, ms) => preview.checkLater(ms), LATER);
    await until("its picture", isAt, 0, page);
    expect(await run(told)).toEqual([]);

    const url = await openWith("b");
    await run((preview, ms) => preview.checkLater(ms), LATER);
    await until("the end of its first try", () => document.querySelector("#stage iframe") === null);
    await until("its second try", isLoaded, url);
    await run((preview, ms) => preview.checkLater(ms), LATER);
    await until("the words", hasStopped, "This graphic did not start.");
    expect(await run(() => document.querySelectorAll("iframe").length)).toBe(0);
  });

  test("is stopped too while its clip is only near the playhead", async () => {
    const { run, until, clips } = await openLive("never", "title");
    await run((preview) => {
      const state = structuredClone(preview.state);
      for (const one of state.project.tracks[0]?.clips ?? []) one.start = 30;
      preview.set(state);
    });
    await until("the end", toldTimes, 1);
    expect(await run(() => document.querySelectorAll("iframe").length)).toBe(1);
    const events = await run((preview) =>
      preview.events.filter(({ event }) => event === "problem"),
    );
    const payload = { clipId: clips[0]?.id, message: STOPPED };
    expect(events.map(({ payload }) => payload)).toEqual([payload]);
    // It is not under the playhead, so the stage has nothing to say.
    expect(await run((preview) => preview.words())).toEqual([]);
  });

  // The app has only so many hosts, and gives them out again one day. On some systems the process of a
  // page that hung goes on, and no page of its host would ever run.
  const getHostOf = (preview: Api, again: { key: string; liveUrl: string }) => {
    const { title: old, ...others } = preview.answers.graphics;
    preview.answer({ graphics: { ...others, title: { ...again, renderedUrl: null } } });
    const state = structuredClone(preview.state);
    for (const one of state.graphics) if (one.id === "title") one.values = { look: "newer" };
    preview.set(state);
  };

  test("leaves its host to nobody", async () => {
    const { run, until, untilSeen, pageOf, server } = await openLive("loops", "title");
    await run((preview) => preview.stage.seek(120));
    await until("the words", hasStopped, STOPPED);
    const again = { key: "newer", liveUrl: pageOf("title").replace("title.", "loops.") };
    await run(getHostOf, again);
    // The old look is still there, and that is said.
    const note = "Getting this graphic ready.";
    await until("the note", hasStopped, note);
    await run((preview) => preview.watchFor(1500));
    expect(await run(isLoaded, again.liveUrl)).toBe(false);
    expect((await run((preview) => preview.words())).sort()).toEqual([note, STOPPED].sort());
    const event = { graphicId: "title", key: "newer", url: `${server.address}/title.webm` };
    await run((preview, event) => preview.send("rendered", event), event);
    await untilSeen(120, "title.webm");
    expect(await run((preview) => preview.words())).toEqual([STOPPED]);
  });

  test("does not stop a graphic that gets its host", async () => {
    const { run, until, untilSeen, pageOf } = await openLive("loops", "title");
    await untilSeen(0, page, "loops/index.html");
    await run((preview) => preview.stage.seek(120));
    await untilSeen(120, page);
    // Its frame is still there, and hangs.
    const again = { key: "newer", liveUrl: pageOf("title").replace("title.", "loops.") };
    await run(getHostOf, again);
    // Its old page goes when the new one has drawn.
    const isAlone = (_: Api, url: string) =>
      [...document.querySelectorAll("iframe")].map(({ src }) => src).join() === url;
    await until("its new page, and no other", isAlone, again.liveUrl);
    await run((preview) => preview.stage.seek(130));
    await untilSeen(130, page);
    // The other one lost its place, and never had the time to be given up.
    expect(await run(told)).toEqual([]);
  });

  /** From now on every frame that is gone for good is noted, with what was in it at the end. */
  const noteGone = () => {
    const gone: (string | null)[] = [];
    Object.assign(window, { gone });
    new MutationObserver((records) => {
      for (const node of records.flatMap(({ removedNodes }) => [...removedNodes])) {
        if (!(node instanceof Element) || node.isConnected) continue;
        const frames = node.matches("iframe") ? [node] : [...node.querySelectorAll("iframe")];
        for (const frame of frames) gone.push(frame.getAttribute("src"));
      }
    }).observe(document, { childList: true, subtree: true });
  };
  const gone = () => (window as unknown as { gone: string[] }).gone;
  const deleteClip = (preview: Api) => {
    const state = structuredClone(preview.state);
    state.project.tracks.shift();
    preview.set(state);
  };
  const changeLook = (preview: Api, liveUrl: string) => {
    const loops = { key: "newer", liveUrl, renderedUrl: null };
    preview.answer({ graphics: { ...preview.answers.graphics, loops } });
    const state = structuredClone(preview.state);
    for (const one of state.graphics) if (one.id === "loops") one.values = { look: "newer" };
    preview.set(state);
  };

  // On Windows the process of a page that hung goes on for seconds after its frame is gone, and for
  // good if another page of its host comes. An empty page in its frame ends it at once.
  test.each<[string, (preview: Api, liveUrl: string) => void, number]>([
    ["its clip is deleted", deleteClip, 1],
    ["the playhead goes far away", (preview) => preview.stage.seek(5000), 2],
    ["its look changes", changeLook, 1],
    ["another project is opened", (preview) => preview.set({ ...preview.state, folder: "b" }), 1],
    ["the stage is closed", (preview) => preview.stage.close(), 2],
  ])("leaves no process behind when %s before it is found out", async (_, leave, least) => {
    const { run, until, untilSeen, pageOf, busyPages } = await openLive("loops", "title");
    await untilSeen(0, page, "loops/index.html");
    await run(noteGone);
    await run((preview) => preview.stage.seek(120));
    await untilSeen(120, page);
    expect(await busyPages()).toBe(1);
    await run(leave, pageOf("title").replace("title.", "another."));
    await until(
      "the end of its frame",
      (_, least) => {
        return (window as unknown as { gone: string[] }).gone.length >= least;
      },
      least,
    );
    expect(new Set(await run(gone))).toEqual(new Set(["about:blank"]));
    // With another project the same page comes back, and hangs again.
    if (_ !== "another project is opened") expect(await busyPages()).toBe(0);
  });

  test("goes in the end if it keeps the empty page out, and leaves its host to nobody", async () => {
    // An engine keeps its pages from listening for `beforeunload`, but a page can get around that.
    // Without this feature Chrome always waits for its answer, as other versions do.
    const args = ["--disable-features=AsyncBeforeUnload"];
    const opened = await openLiveIn(args, "?stays", "loops", "title");
    const { run, until, untilSeen, pageOf, busyPages } = opened;
    await untilSeen(0, page, "loops/index.html");
    await run(noteGone);
    await run((preview) => preview.stage.seek(120));
    await untilSeen(120, page);
    expect(await busyPages()).toBe(1);
    await run(deleteClip);
    await until("the end of its frame", () => {
      return (window as unknown as { gone: string[] }).gone.length > 0;
    });
    // Windows can let the process go on for a while.
    if (process.platform === "linux") expect(await busyPages()).toBe(0);

    const again = { key: "newer", liveUrl: pageOf("title").replace("title.", "loops.") };
    await run(getHostOf, again);
    await until("the note", hasStopped, "Getting this graphic ready.");
    await run((preview) => preview.watchFor(1500));
    expect(await run(isLoaded, again.liveUrl)).toBe(false);
  });

  test("is named, and not loaded once more, if it keeps the empty page out", async () => {
    const args = ["--disable-features=AsyncBeforeUnload"];
    const { run, until, untilSeen } = await openLiveIn(args, "?stays", "loops", "title");
    await untilSeen(0, page, "loops/index.html");
    await run((preview) => preview.stage.seek(120));
    await until("the words", hasStopped, STOPPED);
    await run((preview) => preview.watchFor(1500));
    expect(await run((preview) => preview.words())).toEqual([STOPPED]);
    expect(await run(() => document.querySelectorAll("#stage iframe").length)).toBe(1);

    // Its process may still be there, so it is not loaded when the project is opened again either.
    await run((preview) => {
      const { state, answers } = preview;
      preview.stage.close();
      preview.open(state, answers, { liveGraphics: true });
    });
    await untilSeen(0, page);
    await run((preview) => preview.watchFor(1500));
    expect(await run(() => document.querySelectorAll("#stage iframe").length)).toBe(1);
  });

  test("cannot pass off a page of its own as the empty one", async () => {
    const { run, until, pageOf, gone } = await open();
    const all = Array.from({ length: MOST_PAGES }, (_, index) => graphic(`one${index}`, 300));
    const state = project(look, {
      ...{ media: [], graphics: all },
      tracks: all.map((one) => track("graphics", clip(one))),
    });
    const graphics = Object.fromEntries(
      all.map(({ id }, index) => {
        const how = index % 2 === 0 ? "?rewrites" : "?wanders";
        const liveUrl = pageOf("title").replace("title.", `${id}.`) + how;
        return [id, { key: id, liveUrl, renderedUrl: null }];
      }),
    );
    await run(
      (preview, state, answers) => preview.open(state, answers, { liveGraphics: true }),
      ...([state, { views: {}, sounds: {}, graphics }] as const),
    );
    // Those that wander go before they have loaded. The others load again and again.
    await run(() => {
      const counts = new Map<EventTarget, number>();
      Object.assign(window, { counts });
      const count = ({ target }: Event) => {
        if (target instanceof HTMLIFrameElement) counts.set(target, (counts.get(target) ?? 0) + 1);
      };
      document.addEventListener("load", count, true);
    });
    const areBusy = (_: Api, most: number) => {
      const { counts } = window as unknown as { counts: Map<EventTarget, number> };
      return [...counts.values()].filter((count) => count > 3).length === most;
    };
    await until("their loading again and again", areBusy, MOST_PAGES / 2);
    const left = Date.now();
    await run((preview) => {
      const state = structuredClone(preview.state);
      state.project.tracks = [];
      preview.set(state);
    });
    await expect.poll(() => gone.length, { timeout: 60_000 }).toBe(MOST_PAGES);
    // One that wanders fast enough can keep the empty page out for ten seconds. Then its host is not
    // used again.
    const early = gone.filter(({ at }) => at - left < 9500);
    expect(early.filter(({ isEmpty }) => !isEmpty)).toEqual([]);
    // The others have no way to do that.
    const rewriting = early.filter(({ url }) => url.endsWith("?rewrites"));
    expect(rewriting).toHaveLength(MOST_PAGES / 2);
  });

  test("comes back if it hung without anybody noticing", async () => {
    // The app gives the same address again as long as the graphic looks the same.
    const { run, until } = await openLiveIn([], "?hangs", "title");
    await until("its picture", isAt, 0, page);
    await run((preview) => preview.watchFor(2000));
    await run(async (preview) => {
      preview.stage.seek(1000);
      while (document.querySelector("#stage iframe")) await preview.watchFor(1);
      preview.stage.seek(0);
    });
    await until("its picture again", isAt, 0, page);
  });

  test("is not loaded in a browser that could not take it away, and its render is shown", async () => {
    const { run, until, pageOf, server } = await open();
    await run(() => {
      Object.assign(Element.prototype, { moveBefore: undefined });
    });
    const state = project(look, {
      ...{ media: [], graphics: [title] },
      tracks: [track("graphics", clip(title))],
    });
    const answer = { key: "a", liveUrl: `${pageOf("title")}?hangs`, renderedUrl: null };
    await run(
      (preview, state, answers) => preview.open(state, answers, { liveGraphics: true }),
      ...([state, { views: {}, sounds: {}, graphics: { title: answer } }] as const),
    );
    await until("the note", hasStopped, "Getting this graphic ready.");
    expect(await run(() => document.querySelectorAll("iframe").length)).toBe(0);
    await run((preview, url) => {
      preview.send("rendered", { graphicId: "title", key: "a", url });
    }, `${server.address}/title.webm`);
    await until("its render", isAt, 0, "title.webm");
    expect(await run((preview) => preview.words())).toEqual([]);
  });

  test("is to blame if the next page at its host never says a word", async () => {
    const { run, until, untilSeen, pageOf, server } = await openLive("loops", "title");
    await untilSeen(0, page, "loops/index.html");
    // A picture stands in for a page that cannot run.
    const liveUrl = pageOf("title")
      .replace("title.", "loops.")
      .replace(/title.*/, "photo.svg");
    await run(getHostOf, { key: "newer", liveUrl });
    await until("its frame", isLoaded, liveUrl);
    await until(
      "the end of its frame",
      (_, url) => {
        return ![...document.querySelectorAll("iframe")].some(({ src }) => src === url);
      },
      liveUrl,
    );
    const note = "Getting this graphic ready.";
    await until("the note", hasStopped, note);
    expect(await run(told)).toEqual([]);
    const event = { graphicId: "title", key: "newer", url: `${server.address}/title.webm` };
    await run((preview, event) => preview.send("rendered", event), event);
    await untilSeen(0, "title.webm");
  });

  test("does not hold up the others while they play", async () => {
    const { run, until } = await openLive("loops", "title");
    await run((preview) => preview.stage.seek(80));
    await until("both", (preview) => Object.values(preview.shown()).every((frame) => frame === 80));
    await run((preview) => preview.stage.play());
    // It stops at frame 100, and the other one goes on from there.
    const samples = await run((preview) => preview.watch(3000));
    const others = samples.map(({ shown, ...one }) => ({
      ...one,
      shown: { title: shown["title/index.html"] ?? -1 },
    }));
    expectOnTime(others, others.length / 5);
    const isAfter = ({ shown }: { shown: { title: number } }) => shown.title > 110;
    expect(others.filter(isAfter).length).toBeGreaterThan(0);
  });
});

describe("more graphics than may be live", () => {
  /** Two too many, one over the other. The first two start a little later than the others. */
  async function openMany(isRendered: boolean) {
    const opened = await open();
    const { run, until, server, pageOf } = opened;
    const all = Array.from({ length: MOST_PAGES + 2 }, (_, index) => graphic(`one${index}`, 300));
    const state = project(look, {
      ...{ media: [], graphics: all },
      tracks: all.map((one, index) => track("graphics", clip(one, { start: index < 2 ? 40 : 0 }))),
    });
    const render = `${server.address}/title.webm`;
    /** What the app answers for a graphic. Each change of it has another key and another host. */
    const answerFor = (id: string, look = "", renderedUrl: string | null = null) => ({
      ...{ key: id + look, renderedUrl },
      liveUrl: pageOf("title").replace("title.", `${id}${look}.`),
    });
    const graphics = Object.fromEntries(
      all.map(({ id }) => [id, answerFor(id, "", isRendered ? render : null)]),
    );
    await run(
      (preview, state, answers) => preview.open(state, answers, { liveGraphics: true }),
      ...([state, { views: {}, sounds: {}, graphics }] as const),
    );
    const loaded = () =>
      run(() =>
        [...document.querySelectorAll<HTMLIFrameElement>("#stage iframe")]
          .map(({ src }) => new URL(src).hostname.split(".")[0])
          .sort(),
      );
    const noWords = () => until("no words", (preview) => preview.words().length === 0);
    return { ...opened, names: all.map(({ id }) => id), loaded, noWords, render, answerFor };
  }
  const note = "Getting this graphic ready.";
  const isNoted = (preview: Api, note: string) => preview.words().includes(note);
  const arePages = (_: Api, count: number) =>
    document.querySelectorAll("#stage iframe").length === count;
  const send = (preview: Api, id: string, key: string, url: string) =>
    preview.send("rendered", { graphicId: id, key, url });

  test("those under the playhead come first, and the others say that they wait", async () => {
    const { run, until, names, loaded, noWords, render } = await openMany(false);
    await until("the pages", arePages, MOST_PAGES);
    // On a slow computer their first frames take a while.
    await noWords();
    expect(await loaded()).toEqual(names.slice(2));

    // Now all are under the playhead. Those that are seen stay.
    await run((preview) => preview.stage.seek(50));
    await until("the note", isNoted, note);
    expect(await loaded()).toEqual(names.slice(2));
    expect(await run(told)).toEqual([]);

    // A render ends the wait of one of them, and another gives its place to the last.
    await run(send, "one0", "one0", render);
    await run(send, "one5", "one5", render);
    await noWords();
    expect(await loaded()).toEqual(["one1", ...names.slice(2).filter((name) => name !== "one5")]);
  });

  test("one that was held up keeps its place until it is back", async () => {
    const { run, until, names, loaded } = await openMany(false);
    await until("the pages", arePages, MOST_PAGES);
    await until("no words", (preview) => preview.words().length === 0);
    await run((preview) => {
      const counts: number[] = [];
      Object.assign(window, { counts });
      new MutationObserver(() => counts.push(document.querySelectorAll("iframe").length)).observe(
        document,
        { childList: true, subtree: true },
      );
      preview.holdUp("one2", 8000);
      preview.stage.seek(50);
    });
    await until("the end of its first try", arePages, MOST_PAGES - 1);
    await until("the pages again", arePages, MOST_PAGES);
    expect(await loaded()).toEqual(names.slice(2));
    const counts = await run(() => (window as unknown as { counts: number[] }).counts);
    expect(Math.max(...counts)).toBe(MOST_PAGES);
    expect(await run(told)).toEqual([]);
  });

  test("one that is rendered takes no place, and is live again when it changes", async () => {
    const { run, until, names, loaded, noWords, render, answerFor } = await openMany(true);
    await run((preview) => preview.stage.seek(50));
    await noWords();
    await until("the renders", (preview) => preview.shown()["title.webm"] === 50);
    expect(await loaded()).toEqual([]);
    const change = (ids: string[], look: string) => {
      const graphics = Object.fromEntries(ids.map((id) => [id, answerFor(id, look)]));
      return run(
        (preview, graphics, look) => {
          const state = structuredClone(preview.state);
          for (const one of state.graphics) if (one.id in graphics) one.values = { look };
          preview.answer({ graphics: { ...preview.answers.graphics, ...graphics } });
          preview.set(state);
        },
        graphics,
        look,
      );
    };
    await run(() => {
      const moments: string[][] = [];
      Object.assign(window, { moments });
      new MutationObserver(() => {
        const pages = document.querySelectorAll<HTMLIFrameElement>(
          'iframe:not([src="about:blank"])',
        );
        moments.push([...pages].map(({ src }) => new URL(src).hostname.split(".")[0] ?? ""));
      }).observe(document, { childList: true, subtree: true });
    });
    // The very last one: it was over the limit when all of them asked for a page.
    await change(["one7"], "new");
    await until("its page", arePages, 1);
    expect(await loaded()).toEqual(["one7new"]);
    await noWords();
    // So it is on the screen when it changes again, and stays there until the newer one can be shown.
    const isSeen = () =>
      document.querySelector("#stage iframe")?.checkVisibility({ opacityProperty: true });
    await until("its picture", isSeen);

    // All at once. Two still have their old look, and that is said.
    await change(names, "newer");
    await until("the pages", arePages, MOST_PAGES);
    await until("the note", isNoted, note);
    const live = (await loaded()).map((name) => name?.replace("newer", ""));
    const waiting = names.filter((name) => !live.includes(name));
    expect(waiting).toHaveLength(2);
    await run((preview) => preview.watchFor(1000));
    expect(await run((preview) => preview.words())).toEqual([note]);
    for (const id of waiting) await run(send, id, `${id}newer`, render);
    await noWords();
    // Not even for a moment were there more, but for the old look that was still seen.
    const moments = await run(() => (window as unknown as { moments: string[][] }).moments);
    const newest = moments.map((names) => names.filter((name) => name !== "one7new").length);
    expect(Math.max(...newest)).toBe(MOST_PAGES);
    expect(Math.max(...moments.map(({ length }) => length))).toBe(MOST_PAGES + 1);
  });
});

describe("the computer's sound output", () => {
  test("that stops is started again, and the project loses no time", async () => {
    const { run, until, untilSeen } = await openAll();
    await untilSeen(0, "field.mp4");
    await run((preview) => preview.stage.play());
    await until("sound", (preview) => preview.stage.frame > 30 && preview.output() === "running");
    const before = await run((preview) => ({
      ...{ ...preview.sound(), frame: preview.stage.frame, at: performance.now() },
    }));
    await run((preview) => preview.stopOutput());
    await until(
      "time without it",
      (preview, frame) => preview.stage.frame > frame + 45,
      before.frame,
    );
    const during = await run((preview) => preview.sound());
    expect(during.started).toBe(before.started);
    // What had been handed over would be heard late if it stayed.
    expect(during.stopped).toBeGreaterThan(before.stopped);
    await run((preview) => preview.letOutputGo());
    await until("sound again", (preview, count) => preview.sound().started > count, before.started);
    const after = await run((preview) => ({ frame: preview.stage.frame, at: performance.now() }));
    const lost = (after.at - before.at) / 1000 - (after.frame - before.frame) / 30;
    // The output stood still for longer than this.
    expect(Math.abs(lost)).toBeLessThan(1);
    expect(await run(told)).toEqual([]);
  });

  test("rests while nothing plays, from the opening of the project on", async () => {
    const { run, until } = await openAll();
    const rests = (preview: Api) => preview.output() === "suspended";
    await until("the first rest", rests);
    await run((preview) => preview.stage.play());
    await until(
      "sound",
      (preview) => preview.sound().started > 0 && preview.output() === "running",
    );
    await run((preview) => preview.stage.pause());
    await until("the second rest", rests);
    expect(await run(told)).toEqual([]);
  });

  test("plays from the right place after a rest, without a gap", async () => {
    const { run, until, untilSoundIsThere, heardFrom } = await openAll();
    const rests = (preview: Api) => preview.output() === "suspended";
    await run((preview) => preview.record());
    await untilSoundIsThere();
    for (const from of [90, 137]) {
      await until("a rest", rests);
      await run((preview, from) => preview.stage.seek(from), from);
      await run((preview) => preview.stage.play());
      await until("two seconds", (preview, from) => preview.stage.frame > from + 60, from);
      expect(await heardFrom(from)).toBeGreaterThan(2);
    }
  });
});

describe("clips that come thick and fast", () => {
  const image = (name: string) => ({ ...footage(name, 300), kind: "image" }) as const;
  const openCuts = async (starts: number[], length: number) => {
    const { run, untilSeen, server } = await open();
    const media = starts.map((start) => image(`at${start}`));
    const clips = media.map((item, index) => clip(item, { start: starts[index] ?? 0, length }));
    const state = project(look, {
      media: [field, ...media],
      tracks: [track("footage", clip(field)), ...clips.map((one) => track("footage", one))],
    });
    const url = `${server.address}/photo.svg`;
    const views = Object.fromEntries(media.map(({ id }) => [id, { pictureUrl: `${url}?${id}` }]));
    await run(
      (preview, state, answers) => preview.open(state, answers, { liveGraphics: true }),
      state,
      {
        ...{ sounds: {}, graphics: {} },
        views: { ...views, field: { videoUrl: `${server.address}/field.mp4` } },
      },
    );
    await untilSeen(0, "field.mp4");
    /** Plays, and says at which frame each picture was asked for. */
    return run(
      (preview, to) => {
        const made: Record<string, number> = {};
        const looks: { at: number }[] = [];
        return new Promise<{ made: typeof made; looks: typeof looks }>((done) => {
          const look = () => {
            looks.push({ at: performance.now() });
            for (const { src } of document.querySelectorAll<HTMLImageElement>("#stage img")) {
              made[src.split("?at")[1] ?? ""] ??= preview.stage.frame;
            }
            if (preview.stage.frame < to) requestAnimationFrame(look);
            else done({ made, looks });
          };
          preview.stage.play();
          look();
        });
      },
      Math.max(...starts),
    );
  };

  test("are loaded in the order in which they are due, whatever their tracks", async () => {
    const { made } = await openCuts([100, 85, 95, 80, 90], 60);
    const order = Object.keys(made).sort((a, b) => (made[a] ?? 0) - (made[b] ?? 0));
    expect(order).toEqual(["80", "85", "90", "95", "100"]);
  });

  test("are all loaded before they are due", async () => {
    const starts = Array.from({ length: 60 }, (_, index) => 70 + index * 2);
    const { made, looks } = await openCuts(starts, 2);
    // A computer that is held up skips some of these cuts itself.
    const early = starts.filter((start) => (made[start] ?? Infinity) < start);
    if (keptUp(looks)) expect(early.length).toBeGreaterThan(starts.length * 0.8);
    expect(early.length).toBeGreaterThan(0);
  });
});

test("sounds that cannot be fetched are named, and heard when they can be", async () => {
  let isRefused = true;
  const before = (path: string) =>
    path.endsWith(".wav") && isRefused ? ("refuse" as const) : undefined;
  const { run, until, heardFrom } = await openAll({}, { before });
  await until("the problem", toldTimes, 1);
  const message = "The sound of this clip cannot be played.";
  expect(await run(told)).toEqual([message]);
  isRefused = false;
  await until("the end of the problem", toldTimes, 2);
  await run((preview) => preview.record());
  await run((preview) => preview.stage.play());
  await until("a second", (preview) => preview.stage.frame > 30);
  expect(await heardFrom(0, 0.8)).toBeGreaterThan(0.2);
  expect(await run(told)).toEqual([message, null]);
});

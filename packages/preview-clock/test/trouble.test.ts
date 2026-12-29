// What the preview does when something goes wrong, in a real Chrome.
import { describe, expect, test, vi } from "vitest";
import { stripAt } from "./material.ts";
import type { Api, Look } from "./page.ts";
import { clip, footage, graphic, project, track } from "./project.ts";
import { field, keptUp, look, page, title, told, toldTimes, useScene } from "./scene.ts";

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
    await until("the words", (preview) => preview.words().length === 1);
    const message = "This file cannot be shown in the preview.";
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
    await until("the words", (preview) => preview.words().length === 1);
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
    await until("the words", (preview) => preview.words().length === 1);
    trouble.isOn = false;
    await until("no words", (preview) => preview.words().length === 0);
    expect(await isPainted("#stage img")).toBe(true);
  });
});

// The live pages share one process of the browser, so one that never ends stops all of them.
describe("a graphic that never ends drawing", () => {
  /** Two graphics that play live, and one of them is `name`. */
  async function openTwo(name: "loops" | "never") {
    const opened = await open();
    const { address } = opened.server;
    const bad = graphic(name, 300);
    // The first to be loaded, and the first to be asked for each frame.
    const badClip = clip(bad);
    const state = project(look, {
      ...{ media: [], graphics: [bad, title] },
      tracks: [track("graphics", badClip), track("graphics", clip(title))],
    });
    const live = (name: string) => ({
      ...{ key: name, liveUrl: `${address}/${name}/index.html`, renderedUrl: null },
    });
    const graphics = { [name]: live(name), title: live("title") };
    await opened.run(
      (preview, state, answers) => preview.open(state, answers, { liveGraphics: true }),
      ...([state, { views: {}, sounds: {}, graphics }] as const),
    );
    return { ...opened, badClip };
  }

  const hasStopped = (preview: Api) => preview.words().includes("This graphic has stopped.");

  test("is stopped and named, and the others go on", async () => {
    const { run, until, untilSeen, server, badClip } = await openTwo("loops");
    await untilSeen(0, page, "loops/index.html");
    await run((preview) => preview.stage.seek(120));
    await untilSeen(120, page);
    await until("the words", hasStopped);
    expect(await run((preview) => preview.words())).toEqual(["This graphic has stopped."]);
    await run((preview) => preview.stage.seek(130));
    await untilSeen(130, page);
    const events = await run((preview) =>
      preview.events.filter(({ event }) => event === "problem"),
    );
    expect(events.map(({ payload }) => payload)).toEqual([
      { clipId: badClip.id, message: "This graphic has stopped." },
    ]);

    // Its render ends the problem.
    const event = { graphicId: "loops", key: "loops", url: `${server.address}/title.webm` };
    await run((preview, event) => preview.send("rendered", event), event);
    await untilSeen(130, page, "title.webm");
    await until("the end of the problem", toldTimes, 2);
    expect(await run((preview) => preview.words())).toEqual([]);
  });

  test("is stopped too when it never drew anything", async () => {
    const { run, until, untilSeen } = await openTwo("never");
    await until("a word", (preview) => preview.words().length > 0);
    expect(await run((preview) => [...new Set(preview.words())])).toEqual([
      "Getting this graphic ready.",
    ]);
    await run((preview) => preview.stage.seek(7));
    await untilSeen(7, page);
    await until("the words", hasStopped);
    expect(await run((preview) => preview.words())).toEqual(["This graphic has stopped."]);
    await run((preview) => preview.stage.play());
    expect(await run((preview) => preview.watchFrames("title/index.html", 11))).toBe(11);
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
    const { run, until, heardFrom } = await openAll();
    const rests = (preview: Api) => preview.output() === "suspended";
    await run((preview) => preview.record());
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

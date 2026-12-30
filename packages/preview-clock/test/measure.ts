// Plays a project of a minute, with two tracks of footage, two of graphics, and music, and says how
// far each layer was from the playhead, from the first moment on. The place of the music is found in
// a recording of what went to the sound output, and the output says when that was heard. All this is
// done once for each way that the preview can be set up, and every run is in the table at the end:
//
//   node packages/preview-clock/test/measure.ts [--seconds 60]
//
// Run it while the computer has little else to do. It is no test: on a computer that is too slow
// it says so with its numbers.
import { cp, mkdir } from "node:fs/promises";
import { cpus, loadavg } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { browserScript, testContext } from "@motionwright/engine-api/test-tools";
import { temporaryFolder } from "./browser.ts";
import { type Look, makeFootage, makeNoise, makePage, makeRender } from "./material.ts";
import { openStage } from "./open.ts";
import { clip, footage, graphic, music, project, track } from "./project.ts";

const { values } = parseArgs({ options: { seconds: { type: "string", default: "60" } } });
const seconds = Number(values.seconds);
/** Each track has three clips, so there are two cuts, where a new file has to start in time. */
const CLIPS = 3;
const look: Look = { width: 1280, height: 720, framesPerSecond: 30, seconds: seconds / CLIPS };
const length = look.seconds * look.framesPerSecond;
const ROWS = { back: 0, front: 1, title: 2, caption: 3 };
const footageNames = ["back", "front"] as const;
const graphicNames = ["title", "caption"] as const;
const rows: object[] = [];
const parts = Array.from({ length: CLIPS }, (_, part) => part);

const { folder, remove } = await temporaryFolder();
const { ffmpegPath } = testContext();
const followPage = await browserScript("follow-page");
await mkdir(folder, { recursive: true });
for (const name of footageNames) {
  await makeFootage(ffmpegPath, join(folder, `${name}0.mp4`), look, ROWS[name]);
}
for (const name of graphicNames) {
  await makeRender(ffmpegPath, join(folder, `${name}0.webm`), look, ROWS[name]);
  await makePage(join(folder, `${name}0`), look, ROWS[name], followPage);
}
for (const part of parts.slice(1)) {
  for (const name of [
    ...footageNames.map((name) => `${name}#.mp4`),
    "title#.webm",
    "caption#.webm",
  ]) {
    await cp(join(folder, name.replace("#", "0")), join(folder, name.replace("#", String(part))));
  }
  for (const name of graphicNames) {
    await cp(join(folder, `${name}0`), join(folder, `${name}${part}`), { recursive: true });
  }
}
await makeNoise(join(folder, "music.wav"), seconds);

async function measure(liveGraphics: boolean, softwareDecoding: boolean) {
  const args = softwareDecoding ? ["--disable-accelerated-video-decode"] : [];
  const { run, until, photograph, server, pageOf, close } = await openStage(folder, look, { args });
  try {
    const song = music("music", length * CLIPS);
    const media = footageNames.flatMap((name) => parts.map((part) => footage(name + part, length)));
    const graphics = graphicNames.flatMap((name) =>
      parts.map((part) => graphic(name + part, length)),
    );
    const clipsOf = (name: string) =>
      [...media, ...graphics]
        .filter(({ id }) => id.startsWith(name))
        .map((one, part) => clip(one, { start: part * length, length }));
    const state = project(look, {
      ...{ media: [...media, song], graphics },
      tracks: [
        ...footageNames.map((name) => track("footage", ...clipsOf(name))),
        ...graphicNames.map((name) => track("graphics", ...clipsOf(name))),
        track("sound", clip(song)),
      ],
    });
    const { address } = server;
    const views = media.map(({ id }) => [id, { videoUrl: `${address}/${id}.mp4` }]);
    const looks = graphics.map(({ id }) => {
      const liveUrl = pageOf(id);
      return [
        id,
        { key: "a", liveUrl, renderedUrl: liveGraphics ? null : `${address}/${id}.webm` },
      ];
    });
    const answers = {
      views: Object.fromEntries(views),
      sounds: { music: `${address}/music.wav` },
      graphics: Object.fromEntries(looks),
    };
    await run(
      (preview, state, answers, options) => preview.open(state, answers, options),
      ...([state, answers, { liveGraphics }] as const),
    );
    const isReady = (preview: import("./page.ts").Api) => {
      const frames = Object.values(preview.shown());
      return frames.length === 4 && frames.every((frame) => frame === 0);
    };
    await until("the first frame", isReady);
    await run((preview) => preview.record());
    const load = loadavg()[0]?.toFixed(1);
    await run((preview) => preview.stage.play());
    const samples = await run((preview, ms) => preview.watch(ms), seconds * 1000 - 200);
    await run((preview) => preview.stage.pause());
    const loadAfter = loadavg()[0]?.toFixed(1);
    await until("a rest", (preview) => preview.output() === "suspended");
    const recording = await run(
      async (preview, url) => preview.compareRecording(await preview.samples(url), 0),
      `${address}/music.wav`,
    );
    const [first, last] = [samples[0], samples.at(-1)];
    const lasted = (last?.at ?? 0) - (first?.at ?? 0);
    const rate = ((samples.length / lasted) * 1000).toFixed(1);
    const layers = [...footageNames, ...graphicNames, "music"].map((name) => {
      const distances = samples.map(({ clock, shown, heard }) => {
        if (name === "music") {
          const second = heard + (recording.shift - recording.begin) / 48_000;
          // Before its first sample it stands at the beginning, as the pictures do.
          return Math.abs(Math.max(0, Math.floor(second * look.framesPerSecond)) - clock);
        }
        const own = Object.entries(shown).find(([file]) => file.startsWith(name));
        const part = Number(own?.[0][name.length]);
        return own ? Math.abs(own[1] + part * length - clock) : Number.POSITIVE_INFINITY;
      });
      const row = {
        ...{ live: liveGraphics, software: softwareDecoding, layer: name },
        ...{ "load before": load, "load after": loadAfter, "refreshes/s": rate },
        "at most 1 frame off, %": share(distances, (distance) => distance <= 1),
        "at most 2 frames off, %": share(distances, (distance) => distance <= 2),
        "most frames off": Math.max(...distances),
        "and when, s":
          Math.round((samples[distances.indexOf(Math.max(...distances))]?.clock ?? 0) / 3) / 10,
      };
      rows.push(row);
      return row;
    });

    // What was really on the screen together. A photograph disturbs what plays, so these are
    // taken afterwards, a few frames apart.
    await run((preview) => preview.stage.seek(0));
    await until("the first frame again", isReady);
    await run((preview) => preview.stage.play());
    const spreads: number[] = [];
    for (let count = 0; count < 12; count++) {
      await new Promise((done) => setTimeout(done, 1000));
      const seen = await photograph(ROWS.front, ROWS.title, ROWS.caption);
      const frames = seen.map((frame) => frame ?? Number.NaN);
      spreads.push(Math.max(...frames) - Math.min(...frames));
    }
    const title = `Live graphics: ${liveGraphics}. Decoding in software: ${softwareDecoding}.`;
    console.log(`\n${title}`);
    console.log(`Load before: ${load}, after: ${loadAfter}, of ${cpus().length} cores.`);
    console.table(layers);
    const { exact, rest } = recording;
    console.log(
      `Music without a gap or a jump: ${exact / 48_000} s, and then ${rest} samples more.`,
    );
    console.log(`Frames between the layers in 12 photographs: ${spreads.join(" ")}`);
    const { started } = await run((preview) => preview.sound());
    console.log(`Pieces of sound started: ${started}.`);
    const told = await run((preview) => preview.events.map(({ at, payload }) => [at, payload]));
    for (const one of told) console.log(JSON.stringify(one));
  } finally {
    await close();
  }
}

const share = (all: number[], isGood: (one: number) => boolean) =>
  Number(((all.filter(isGood).length / all.length) * 100).toFixed(2));

try {
  for (const liveGraphics of [true, false]) {
    for (const softwareDecoding of [false, true]) await measure(liveGraphics, softwareDecoding);
  }
  console.log("\nAll of it, in the order in which it was measured:");
  console.table(rows);
} finally {
  await remove();
}

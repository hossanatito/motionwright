// For a while only: looks for the reason why a paused stage once stayed at another frame than the playhead
// on GitHub's Windows, for longer than a minute. It goes to the same frames as the test "every layer shows
// exactly the frame of the playhead", again and again, on a stage in a new Chrome and then on others in the
// same one, and prints the state of the stage whenever a frame is late. It is a measurement and no test: it
// ends with 0 whatever it finds, but not if it could not look.
//
//   node --disable-warning=ExperimentalWarning packages/preview-clock/test/hunt.ts --minutes 10 --beside
//
// With `--beside` two files of tests of this package run all the while, one round after the other.
import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { browserScript, testContext } from "@motionwright/engine-api/test-tools";
import { temporaryFolder } from "./browser.ts";
import { type Look, makeFootage, makeNoise, makePage } from "./material.ts";
import { type Opened, openStage } from "./open.ts";
import { clip, footage, graphic, music, project, track } from "./project.ts";

const { values } = parseArgs({
  options: {
    minutes: { type: "string", default: "10" },
    beside: { type: "boolean", default: false },
  },
});
const minutes = Number(values.minutes);
if (!(minutes > 0)) throw new Error("--minutes takes a number above 0.");

const look: Look = { width: 640, height: 360, framesPerSecond: 30, seconds: 10 };
const FRAMES = [0, 1, 137, 136, 299, 0];
const NAMES = ["field.mp4", "title/index.html"];
/** So many stages each Chrome has, the first of which is new like the Chrome. */
const STAGES = 10;
/** The state is printed when a frame is so late. After the last one it is given up, as the test does. */
const LATE_MS = [2000, 10_000, 60_000];

const print = (text: string) => console.log(`${new Date().toISOString().slice(11, 23)}  ${text}`);

const { folder, remove } = await temporaryFolder();
await Promise.all([
  makeFootage(testContext().ffmpegPath, join(folder, "field.mp4"), look, 0),
  makePage(join(folder, "title"), look, 1, await browserScript("follow-page")),
  makeNoise(join(folder, "music.wav"), 26),
]);

const [field, song, title] = [
  footage("field", 300),
  music("music", 26 * 30),
  graphic("title", 300),
];
const state = project(look, {
  ...{ media: [field, song], graphics: [title] },
  tracks: [
    track("footage", clip(field)),
    track("graphics", clip(title)),
    track("sound", clip(song, { length: 300 })),
  ],
});

let [steps, stages, late, wrong, never, failed] = [0, 0, 0, 0, 0, 0];
let longest = 0;

/** Waits until the stage says that all is at the frame, and answers whether it ever did. */
async function comes({ run, state }: Opened, frame: number, where: string): Promise<boolean> {
  const from = Date.now();
  let told = 0;
  for (;;) {
    const isThere = await run(
      (preview, frame, names) => {
        const shown = preview.shown();
        return names.every((name) => shown[name] === frame);
      },
      frame,
      NAMES,
    );
    const took = Date.now() - from;
    if (isThere) {
      longest = Math.max(longest, took);
      if (told > 0) print(`${where}: it came after ${took} ms.`);
      return true;
    }
    if (took > (LATE_MS[told] ?? Number.POSITIVE_INFINITY)) {
      told++;
      if (told === 1) late++;
      print(`${where}: not there after ${took} ms.\n${await state()}`);
      if (told === LATE_MS.length) return false;
    }
    await sleep(20);
  }
}

async function goThrough(opened: Opened, stage: number): Promise<void> {
  const { run, photograph, server, pageOf } = opened;
  stages++;
  await run(
    (preview, state, answers, isNew) => {
      if (!isNew) preview.stage.close();
      preview.open(state, answers, { liveGraphics: true });
    },
    state,
    {
      views: { field: { videoUrl: `${server.address}/field.mp4` } },
      sounds: { music: `${server.address}/music.wav` },
      graphics: { title: { key: "first", liveUrl: pageOf("title"), renderedUrl: null } },
    },
    stage === 0,
  );
  for (const [index, frame] of FRAMES.entries()) {
    const where = `Stage ${stages}, number ${stage} of its Chrome, step ${index} to frame ${frame}`;
    await run((preview, frame) => preview.stage.seek(frame), frame);
    steps++;
    if (!(await comes(opened, frame, where))) {
      never++;
      return;
    }
    // What the browser says need not be what it has drawn.
    let photo = await photograph(0, 1);
    for (const from = Date.now(); photo.some((one) => one !== frame); ) {
      if (Date.now() > from + 5000) {
        wrong++;
        print(`${where}: a photograph shows ${JSON.stringify(photo)}.\n${await opened.state()}`);
        break;
      }
      photo = await photograph(0, 1);
    }
  }
}

const end = Date.now() + minutes * 60_000;
let beside: ChildProcess | undefined;
let isOver = false;
const isWindows = process.platform === "win32";
function runBeside(): void {
  const vitest = fileURLToPath(new URL("./vitest.mjs", import.meta.resolve("vitest/package.json")));
  const began = Date.now();
  const files = ["test/trouble.test.ts", "safety/hung.test.ts"];
  beside = spawn(process.execPath, [vitest, "run", ...files], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    stdio: "ignore",
    // So that it can be ended with all that it has started.
    detached: !isWindows,
  });
  beside.once("exit", (code) => {
    if (isOver) return;
    print(
      `The tests beside ended with ${code} after ${Math.round((Date.now() - began) / 1000)} s.`,
    );
    // They take minutes, so these did not even begin.
    if (Date.now() - began < 20_000) {
      print("There is nothing beside any more.");
      process.exitCode = 1;
      return;
    }
    runBeside();
  });
}
if (values.beside) runBeside();

try {
  while (Date.now() < end) {
    let opened: Opened | undefined;
    try {
      opened = await openStage(folder, look);
      for (let stage = 0; stage < STAGES && Date.now() < end; stage++) {
        await goThrough(opened, stage);
      }
    } catch (error) {
      failed++;
      print(`It could not look: ${error instanceof Error ? error.message : error}`);
    }
    await opened?.close().catch((error) => print(`It did not close well: ${error}`));
    const counts = `${stages} stages, ${steps} steps, ${late} late, ${never} never came`;
    print(`${counts}, ${wrong} drawn wrong, ${failed} Chromes failed, longest ${longest} ms`);
  }
} finally {
  isOver = true;
  if (beside?.pid !== undefined && beside.exitCode === null) {
    if (isWindows) spawn("taskkill", ["/pid", String(beside.pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-beside.pid);
  }
  await remove().catch(() => {});
}
if (steps === 0) process.exitCode = 1;

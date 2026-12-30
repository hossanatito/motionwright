// Makes a whole video in the installed app as a person does, on Windows: from the downloads of the
// first start to the finished MP4. During the export somebody presses the X of the window, and goes on
// working. Then the app dies while somebody is editing, and is opened again. At the end the window is
// closed during another export, and nothing of that may be left.
//
//   node apps/desktop/e2e/windows/whole-app.ts <program> --devtools-port <port>
//                                              [--screenshots <folder>]
//
// The port has to be opened from outside before this runs, as apps/desktop/scripts/smoke.mjs says.
// It deletes the programs that the app has downloaded, so that they are fetched again, and it makes a
// project in the user's MotionWright folder. So it belongs on a test computer.
//
// It uses the window with clicks and keys. What is no part of the page is done by scripts/windows:
// maximize.ps1 makes the window larger, close-window.ps1 is the X, and answer-dialog.ps1 types in the
// dialogs for files. Only to know what to expect, it also reads the project's file, asks with
// `prepare_graphic` whether a graphic has been rendered, and hears when the app says that it stays
// open.
//
// Playing is no part of it, and neither is the sound that is heard then: the stage is looked at
// while it stands still, and only the video is listened to. What plays when is tested by
// packages/preview-clock/safety/live.ts and by the tests of packages/preview-clock.
//
// On Linux it does the same with the app's real commands and with Chrome for the window, but without
// the downloads, which are for Windows. See packages/preview-clock/safety/live.ts for how the app is
// built, and for the three variables that name Chrome, FFmpeg and FFprobe. It needs xdotool, xclip and
// Python. The X is that of the app's own window, which stands behind Chrome's there.
//
//   xvfb-run -a node apps/desktop/e2e/windows/whole-app.ts target/debug/motionwright-desktop
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { openAppOnLinux } from "../../../../packages/preview-clock/safety/linux-window.ts";
import {
  needPrograms,
  openApp,
  type Page,
  until,
} from "../../../../packages/preview-clock/safety/real-window.ts";
import type {
  GraphicPreview,
  Project_Serialize as Project,
  RecentProject,
} from "../../src/generated/bindings.ts";
import { checkVideo, Faults } from "./check-video.ts";
import {
  answerQuestion,
  checkQuestion,
  countRefusals,
  isRunning,
  longestLimit,
  pressTheX,
  programsOf,
  shareDone,
} from "./closing.ts";
import {
  clipName,
  footageAt,
  GRAPHICS,
  HEADLINE,
  isOpen,
  isOpening,
  isThere,
  MOVING,
  numberAt,
  PHONE_END,
  SETTINGS,
  SOUND,
  timecode,
} from "./film.ts";
import { answerDialog, Hand } from "./hand.ts";
import { HEIGHT, type Material, makeMaterial, PHONE_FRAMES, patchesOf, WIDTH } from "./material.ts";
import {
  colourAt,
  DIFFERENT_SHARE_ALLOWED,
  differentShare,
  lightShare,
  type Picture,
  placeInPicture,
  readNumber,
  readPng,
  shareOf,
  shrink,
} from "./pictures.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { "devtools-port": { type: "string" }, screenshots: { type: "string" } },
});
const isLinux = process.platform === "linux";
const port = values["devtools-port"];
const program = positionals[0] ?? "";
if (!program || !(port || isLinux)) throw new Error("Name the program, and --devtools-port.");
const pictures = values.screenshots;
if (pictures) mkdirSync(pictures, { recursive: true });

const RENDER_LIMIT_MS = 300_000;
const DOWNLOAD_LIMIT_MS = 600_000;
const PROJECT = "Zoë at sea";
/** An app that dies leaves its browser behind for a while. */
const BROWSER_LIMIT_MS = 120_000;
/** How long the app may go on after an edit before it dies. The plan asks for two seconds. */
const BEFORE_THE_END_MS = 2000;
/** How long the app may take to end while it exports. It gives a render 7 seconds to stop. */
const CLOSE_LIMIT_MS = 15_000;
const NEW_WORDS = "Forty minutes, and then land";
/** What the window's log may say: Chrome asks each site for a small picture, and the app has none. */
const EXPECTED_ERRORS = [/ 404 .*\/favicon\.ico$/];

const began = Date.now();
/** Says at once how far it is, because only the log can be read on the test computer. */
const say = (words: string) =>
  console.log(`[${((Date.now() - began) / 1000).toFixed(1).padStart(6)} s] ${words}`);
const faults = new Faults(say);

// ---- The app, on either system ----

/** The user's folder, on Linux only. It lasts from the first start to the second. */
const home = isLinux ? mkdtempSync(join(tmpdir(), "mw Zoë ")) : "";
/** Its real name: on Windows, the folder for passing files can be given in a short form. */
const place = realpathSync.native(mkdtempSync(join(tmpdir(), "Zoë Smith ")));

interface Opened {
  hand: Hand;
  page: Page;
  appData: string;
  command<T>(name: string, args?: object): Promise<T>;
  answer(title: string, file: string): Promise<void>;
  /** Makes the window as large as the screen. */
  enlarge(): Promise<void>;
  /** Presses the X of the window. */
  pressTheX(): void;
  /** Fails if the app has ended. */
  checkRunning(): void;
  /** Does what ends the app, and waits until it has ended. */
  end(how: () => void | Promise<void>, limit?: number): Promise<void>;
  /** Ends only the app itself, as a crash does. */
  kill(): Promise<void>;
}

/** Starts the app, does this in its window, and ends it. */
async function withApp(work: (app: Opened) => Promise<void>): Promise<void> {
  const onLinux = isLinux ? openAppOnLinux(program, { home }) : undefined;
  const onWindows = onLinux ? undefined : openApp(program, port ?? "");
  const { appData, command, withPage } = (onLinux ?? onWindows) as NonNullable<
    typeof onLinux | typeof onWindows
  >;
  const mistakes: string[] = [];
  /** Without the app, the window gets no answers any more. */
  let isEnding = false;
  const id = () => onLinux?.id() ?? onWindows?.app.process.pid ?? 0;
  const checkRunning = () => {
    onWindows?.app.checkRunning();
    if (onLinux && !isRunning(id())) throw new Error("The app has ended.");
  };
  const end: Opened["end"] = async (how, limit) => {
    isEnding = true;
    await how();
    const hasEnded = () => (onWindows ? onWindows.app.hasEnded() : !isRunning(id()));
    await until("The end of the app", hasEnded, limit);
  };
  await withPage(async (page) => {
    page.on("pageerror", (error) => {
      if (!isEnding) mistakes.push(String(error));
    });
    page.on("console", (message) => {
      if (message.type() !== "error" || isEnding) return;
      const words = `${message.text()} ${message.location().url ?? ""}`;
      const isExpected = EXPECTED_ERRORS.some((one) => one.test(words));
      say(`The window's log has an error${isExpected ? ", as expected" : ""}: ${words}`);
      if (!isExpected) mistakes.push(words);
    });
    const hand = new Hand(page, checkRunning);
    try {
      await work({
        ...{ hand, page, appData, checkRunning, end },
        pressTheX: () => pressTheX(id()),
        command: (name, args) => command(page, name, args),
        answer: (title, file) => answerDialog(hand, title, file, onWindows?.app.process.pid),
        async enlarge() {
          const size = () =>
            page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio].join(" "));
          const before = await size();
          if (onWindows) {
            const isDone = runScript("maximize.ps1", String(onWindows.app.process.pid));
            if (!isDone) throw new Error("The window could not be made as large as the screen.");
          } else {
            await page.setViewport({ width: 1920, height: 1000 });
          }
          // After the crash it can open as large as it was.
          await hand.until("A window as wide as the screen", () =>
            page.evaluate(() => innerWidth > screen.availWidth - 50),
          );
          say(`Width, height and scaling of the window: ${before}, and now ${await size()}`);
        },
        kill: () => end(() => void (onLinux ?? onWindows?.app.process)?.kill()),
      });
    } catch (error) {
      // After a crash that was meant, there is no window to look at.
      await hand
        .text()
        .then((text) => console.error(`The window says:\n${text}`))
        .catch(() => {});
      report();
      throw error;
    }
  });
  const words = mistakes.length > 0 ? `these mistakes: ${mistakes.join("; ")}` : "no mistakes";
  faults.check(mistakes.length === 0, `the window's log has ${words}`);
}

let isReported = false;

/** On Windows, prints what is running and takes a picture of the desktop, once. */
function report() {
  if (isLinux || isReported) return;
  isReported = true;
  runScript("report.ps1", ...(pictures ? [join(pictures, "desktop-at-failure.png")] : []));
}

/** Runs one of the scripts in scripts/windows, which prints what it found. Says if it worked. */
function runScript(name: string, ...args: string[]): boolean {
  const script = fileURLToPath(new URL(`../../scripts/windows/${name}`, import.meta.url));
  const { status, signal, error } = spawnSync("pwsh", ["-NoProfile", "-File", script, ...args], {
    ...{ stdio: "inherit", timeout: 60_000 },
  });
  if (status !== 0) say(`${name} ended with ${error?.message ?? signal ?? status}`);
  return status === 0;
}

// ---- Pictures of the window ----

interface Photo {
  frame: number;
  about: string;
  /** The stage as the window showed it, as small as the comparison wants it. */
  small: Picture;
  /** The frames beside it have another picture, so that the wrong one would be noticed. */
  isMoving: boolean;
  /** How far the edges of the stage are from whole pixels of the screen, at most. */
  off: number;
}

/**
 * The pictures are compared at 480 pixels across, and a stage that has hardly more of them has lost
 * the edges of its letters. A live title that is right differs by up to 1.08% then, which is more
 * than is allowed: so on 704 pixels, as on a screen of 1920 × 1080 at 150%, and on 656. With 816 it
 * is 0.36%. Renders and footage would pass on the smaller ones too.
 */
const LEAST_WIDTH = 800;

/** What the window shows on its stage now. */
async function photograph(page: Page, ffmpeg: string) {
  const { window, stage } = await page.evaluate(() => {
    // The picture itself. It can be a little smaller than the place that it has.
    const picture = document.querySelector(".stage-picture > :first-child");
    const { x, y, width, height } = picture?.getBoundingClientRect() ?? new DOMRect();
    return {
      window: { width: innerWidth, height: innerHeight, scaling: devicePixelRatio },
      stage: { x, y, width, height },
    };
  });
  const session = await page.createCDPSession();
  const { data } = await session.send("Page.captureScreenshot");
  await session.detach();
  const png = Buffer.from(data, "base64");
  const picture = readPng(ffmpeg, png);
  const on = placeInPicture(picture, window, stage);
  const size = `${on.width.toFixed(1)} × ${on.height.toFixed(1)}`;
  const edges = [on.x, on.y, on.x + on.width, on.y + on.height];
  const off = Math.max(...edges.map((edge) => Math.abs(edge - Math.round(edge))));
  return { png, size, off, width: on.width, small: shrink(picture, on) };
}

/** Goes to a frame with the keys. The keys belong to a field while that has the focus. */
async function goTo(hand: Hand, frame: number) {
  await hand.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const [tens, ones] = [Math.floor(frame / 10), frame % 10];
  const steps = [...Array(tens).fill("Shift+ArrowRight"), ...Array(ones).fill("ArrowRight")];
  await hand.press("Home", ...steps);
  await hand.until(`${timecode(frame)} beside the buttons`, async () =>
    (await hand.text(".time")).startsWith(timecode(frame)),
  );
}

/**
 * Goes to a frame, waits until the stage has come to rest on it, and keeps its picture. Whether it
 * has is seen by the picture alone: the footage's own number, the colours of an open graphic, and
 * of one that opens on black, that a little is there. Whether it is the right little is seen when
 * it is compared with the video.
 *
 * After a jump the old picture stays until the new one is whole. For most frames it can be told
 * apart, but another graphic that opens has a little on black too, so there it has to have changed.
 */
async function look(hand: Hand, ffmpeg: string, frame: number, about: string): Promise<Photo> {
  const { small: old } = await photograph(hand.page, ffmpeg);
  await goTo(hand, frame);
  const expected = numberAt(frame);
  const strip = footageAt(frame)?.strip;
  const graphics = Object.values(GRAPHICS);
  const graphic = graphics.find((clip) => isThere(clip, frame));
  const isMoving = !strip && graphics.some((clip) => isOpening(clip, frame));
  // Its colour is not quite the same while it fades out.
  const levels = graphic && isOpen(graphic, frame) ? 16 : 48;
  let last = "nothing";
  let looksAtOld = 0;
  let before: Picture | undefined;
  let photo: Awaited<ReturnType<typeof photograph>> | undefined;
  const began = Date.now();
  try {
    await hand.until("the stage at rest", async () => {
      photo = await photograph(hand.page, ffmpeg);
      const { small } = photo;
      const number = strip && readNumber(small, strip);
      const share = graphic ? shareOf(small, graphic.part, graphic.colour, levels) : 1;
      const light = lightShare(small);
      last = strip ? `number ${number ?? "not to be read"} of ${expected}` : "no footage here";
      if (graphic) last += `, ${percent(share)} of ${graphic.name}`;
      if (isMoving) last += `, ${percent(light)} of the picture not black`;
      const isStill = before !== undefined && Buffer.compare(before.data, small.data) === 0;
      before = small;
      const isOld = Buffer.compare(old.data, small.data) === 0;
      if (isMoving && isOld) looksAtOld += 1;
      const isInMotion = !isMoving || (!isOld && light > LITTLE.least && light < LITTLE.most);
      return isStill && number === expected && share > 0.2 && isInMotion;
    });
  } catch (error) {
    if (photo) console.log(`The stage, by its colours:\n${sketch(photo.small)}`);
    const why = `The window does not show frame ${frame} (${about}) as it should: ${last}`;
    throw new Error(why, { cause: error });
  } finally {
    if (photo && pictures) {
      writeFileSync(join(pictures, `${frame}-${about.replaceAll(/\W+/g, "-")}.png`), photo.png);
    }
  }
  const { size, width, small, off } = photo as NonNullable<typeof photo>;
  if (width < LEAST_WIDTH) {
    const why = `The stage has only ${size} pixels, which are too few to compare it with the video`;
    throw new Error(`${why}. The window needs a larger screen.`);
  }
  const seconds = ((Date.now() - began) / 1000).toFixed(1);
  if (looksAtOld > 0) last += `, and before that the old picture at ${looksAtOld} looks`;
  say(`Looked at frame ${frame}, ${about}, on a stage of ${size}: ${last}, after ${seconds} s`);
  return { frame, about, small, off, isMoving: isMoving || strip !== undefined };
}

/** Of a title that opens, more than nothing, but less than of any footage. */
const LITTLE = { least: 0.02, most: 0.15 };

const percent = (share: number) => `${(share * 100).toFixed(2)}%`;

/** A picture as a few lines of text, for a computer whose pictures nobody can see. */
function sketch(picture: Picture): string {
  const [columns, rows] = [48, 14];
  const line = (row: number) =>
    Array.from({ length: columns }, (_, column) => {
      const [x, y] = [((column + 0.5) * WIDTH) / columns, ((row + 0.5) * HEIGHT) / rows];
      const [red = 0, green = 0, blue = 0] = colourAt(picture, x, y, 18);
      const [most, least] = [Math.max(red, green, blue), Math.min(red, green, blue)];
      if (most - least > 60)
        return most === red ? (green > 150 ? "Y" : "R") : most === green ? "G" : "B";
      return " .:-=+*#%@"[Math.min(9, Math.floor(most / 25.6))];
    }).join("");
  return Array.from({ length: rows }, (_, row) => `|${line(row)}|`).join("\n");
}

/**
 * Compares what the window showed with the video, and with the frames beside it, so that the numbers
 * tell whether the comparison would notice one frame too many.
 */
function compare(photos: Photo[], video: Map<number, Picture>) {
  const off = Math.max(...photos.map(({ off }) => off));
  faults.check(
    off < 0.05,
    `the stage lies on whole pixels of the screen, within ${off.toFixed(3)} of one`,
  );
  for (const { frame, about, small, isMoving } of photos) {
    const share = (at: number) => {
      const picture = video.get(at);
      return picture ? differentShare(small, picture) : Number.NaN;
    };
    const [before, now, after] = [share(frame - 1), share(frame), share(frame + 1)];
    faults.check(
      now <= DIFFERENT_SHARE_ALLOWED,
      `window and video at frame ${frame}, ${about}: ${percent(now)} differs ` +
        `(from the frame before ${percent(before)}, from the one after ${percent(after)})`,
    );
    comparePatches(small, video.get(frame), frame, about);
    // Footage moves from each frame to the next, but in its fade it is dark.
    if (!isMoving || about.includes("its fade")) continue;
    faults.check(
      Math.min(before, after) > DIFFERENT_SHARE_ALLOWED,
      `one frame off would be noticed at frame ${frame}`,
    );
  }
}

/**
 * By so many levels a colour may differ between the window and the video. Chrome's own arithmetic
 * makes a strong blue up to 9 levels darker. With black at 18 and white at 224, it would be 18.
 */
const PATCH_LEVELS = 12;

/**
 * Compares the four colours that the footage carries. All colours can be a little washed out
 * without any pixel being so different that the comparison of the whole picture counts it.
 */
function comparePatches(small: Picture, video: Picture | undefined, frame: number, about: string) {
  const { strip } = footageAt(frame) ?? {};
  if (!strip || !video) return;
  const both = Object.entries(patchesOf(strip)).map(([name, { x, y, half }]) => {
    const [window, file] = [small, video].map((picture) => colourAt(picture, x, y, half));
    const levels = (window ?? []).map((level, n) => Math.abs(level - (file?.[n] ?? 0)));
    const write = (colour: number[] = []) => colour.map(Math.round).join("/");
    return { off: Math.max(...levels), words: `${name} ${write(window)} and ${write(file)}` };
  });
  faults.check(
    both.every(({ off }) => off <= PATCH_LEVELS),
    `the colours of window and video at frame ${frame}, ${about}: ${both.map(({ words }) => words).join(", ")}`,
  );
}

// ---- What a person does ----

const CLIPS = "[data-clip]";
const FILES = "[aria-label='Files in this project'] li";

/** Waits until the clips on the timeline have these names, in any order. */
async function waitForClips(hand: Hand, about: string, names: string[]) {
  const wanted = names.toSorted().join("\n");
  let there = "";
  try {
    await hand.until(about, async () => {
      // After the place there can be a note, such as that the clip is being prepared.
      const all = (await hand.names(CLIPS)).map((name) => name.replace(/\. .*$/, ""));
      there = all.toSorted().join("\n");
      return there === wanted;
    });
  } catch (error) {
    throw new Error(`${about}: wanted\n${wanted}\nbut the timeline has\n${there}`, {
      cause: error,
    });
  }
  say(`${about}: the timeline is as it should be`);
}

const isOff = (hand: Hand, name: string) =>
  hand.page.evaluate(
    (name) =>
      document.querySelector(`button[aria-label^="${name}"]`)?.getAttribute("aria-disabled") ===
      "true",
    name,
  );

/** The project as it is on the disk, once the window says that it is saved. */
async function savedProject(hand: Hand, folder: string): Promise<Project> {
  await hand.until("Saved", async () => (await hand.text(".saved")) === "Saved");
  return JSON.parse(readFileSync(join(folder, "motionwright.json"), "utf8"));
}

/** What the project on the disk says of its clips, against what the edits have set. */
function checkSettings(project: Project) {
  const write = (all: object[]) =>
    all.map((one) => JSON.stringify(Object.entries(one).toSorted())).toSorted();
  const wanted = write(SETTINGS);
  const there = write(
    project.tracks.flatMap(({ clips }) =>
      clips.map(({ id: _, source: _source, transitionIn: _none, ...settings }) => settings),
    ),
  );
  const missing = wanted.filter((one) => !there.includes(one));
  const other = there.filter((one) => !wanted.includes(one));
  if (missing.length + other.length > 0) {
    throw new Error(`The project has\n${other.join("\n")}\nand not\n${missing.join("\n")}`);
  }
  say("The project on the disk has all the settings");
}

/** The first start: the app fetches Chrome and FFmpeg itself, and says how far it is. */
async function setUp({ hand }: Opened) {
  if (isLinux) return;
  await hand.waitForText("Two free programs to download first");
  const seen: string[] = [];
  const end = await hand.until(
    "The end of the downloads",
    async () => {
      const now = (await hand.text(".progress, .setup-problem")).split("\n").slice(0, 3).join(" ");
      if (now.includes("did not work")) return { problem: now };
      // Each thing that it does, once.
      const [what = ""] = /^\D+/.exec(now) ?? [];
      if (now && !seen.includes(what)) {
        seen.push(what);
        say(`The window says: ${now}`);
      }
      return (await hand.text("h2")) === "New project" ? { problem: "" } : undefined;
    },
    DOWNLOAD_LIMIT_MS,
  );
  if (end.problem) throw new Error(`The window says: ${end.problem}`);
  say("The downloads are there");
}

/** Where the programs are that the app has downloaded, by the same list that it goes by. */
function downloadedPrograms(appData: string) {
  const list = new URL("../../src-tauri/tools.json", import.meta.url);
  const { chrome, ffmpeg } = JSON.parse(readFileSync(list, "utf8"));
  const file = (kind: string, { version }: { version: string }, program: string) =>
    join(appData, "tools", `${kind}-${version}`, program);
  return {
    chrome: file("chrome", chrome, chrome.program),
    ffmpeg: file("ffmpeg", ffmpeg, ffmpeg.ffmpeg),
    ffprobe: file("ffmpeg", ffmpeg, ffmpeg.ffprobe),
  };
}

async function importFiles({ hand, answer }: Opened, files: string[]) {
  for (const file of files) {
    await hand.click("button", /^Import files$/);
    await answer("Import files", file);
    const name = basename(file);
    const end = await hand.until(
      `${name} in the project`,
      async () => {
        const problem = await hand.text(".imports .is-problem");
        const isThere = (await hand.names(FILES)).some((one) => one.includes(name));
        return problem || isThere ? { problem } : undefined;
      },
      RENDER_LIMIT_MS,
    );
    if (end.problem) throw new Error(`The window says: ${end.problem}`);
    say(`Imported ${name}`);
  }
}

/** Puts all clips in their places, changes them, and takes it all back and does it again. */
async function edit({ hand }: Opened, names: Record<keyof Material, string>, folder: string) {
  const { label, title, note, card } = GRAPHICS;
  const film = (what: "phone" | "hdr", start: number, length: number) =>
    clipName(names[what], { start, length }, "Footage");
  const graphic = ({ words, name }: typeof label, start: number, length: number) =>
    clipName(`${words}, ${name}`, { start, length }, "Graphics");

  // The phone's video is dragged there with the mouse, the others go to the playhead.
  const row = await hand.placeOf(FILES, new RegExp(names.phone));
  const lane = await hand.placeOf("[role=row]", /^Footage/);
  const head = await hand.placeOf(".tl-head", /^Footage/);
  await hand.drag(
    { x: row.x + 80, y: row.y + row.height / 2 },
    { x: head.x + head.width + 4, y: lane.y + lane.height / 2 },
  );
  await waitForClips(hand, "Dragged the phone's video", [film("phone", 0, PHONE_FRAMES)]);
  await goTo(hand, PHONE_END);
  await hand.press("w");
  await waitForClips(hand, "Cut off its end", [film("phone", 0, 270)]);
  // A key that follows at once is meant for the new clip, and not for the one chosen before.
  await hand.click("button", new RegExp(`^Add ${names.hdr} to`));
  await hand.press("Delete");
  await hand.click("button", new RegExp(`^Add ${names.hdr} to`));
  await waitForClips(hand, "Added the HDR video", [film("phone", 0, 270), film("hdr", 270, 120)]);
  await goTo(hand, 0);
  await hand.click("button", new RegExp(`^Add ${names.sound} to`));
  const music = clipName(names.sound, SOUND, "Voice");
  const all = [film("phone", 0, 270), film("hdr", 270, 120), music];
  await waitForClips(hand, "Added the sound", all);

  // Cut twice, take the middle out, and close the gap.
  await hand.click(CLIPS, new RegExp(`^${names.phone}`));
  await goTo(hand, 90);
  await hand.press("s");
  await hand.until("Two parts", async () => (await hand.names(CLIPS)).length === 4);
  await goTo(hand, 120);
  await hand.press("s");
  await hand.until("Three parts", async () => (await hand.names(CLIPS)).length === 5);
  await hand.click(CLIPS, /0:03\.00 to 0:04\.00/);
  await hand.press("Delete");
  await hand.click("button", /^Close gap.*Footage$/);
  const cut = [film("phone", 0, 90), film("phone", 90, 150), film("hdr", 240, 120), music];
  await waitForClips(hand, "Took out its middle", cut);

  // The second part goes twice as fast, and all of it is shown.
  await hand.click(CLIPS, /0:03\.00 to 0:08\.00/);
  await hand.press("Enter");
  await hand.click("input", /^Speed, exact value$/);
  await hand.write("200");
  await hand.press("Enter");
  const fast = [film("phone", 0, 90), film("phone", 90, 75), film("hdr", 240, 120), music];
  await waitForClips(hand, "Made the second part faster", fast);
  await (await hand.find("select", /^Size in the picture/)).focus();
  await hand.press("ArrowDown", "Escape");

  await hand.click(CLIPS, new RegExp(`^${names.hdr}`));
  await hand.press("Enter");
  await hand.click("input", /^Fade in, exact value$/);
  await hand.write("0.5");
  await hand.press("Enter", "Escape");
  await hand.click(CLIPS, new RegExp(`^${names.sound}`));
  await hand.press("Enter");
  await hand.click("input", /^Volume, exact value$/);
  await hand.write(String(SOUND.volumePercent));
  await hand.press("Enter", "Escape");

  // The four graphics, each put at the playhead.
  await hand.click("[role=tab]", /^Graphics$/);
  const add = async (one: typeof label, at: number) => {
    await goTo(hand, at);
    await hand.click("button", new RegExp(`^${one.name}`));
    const { words, name } = one;
    const place = new RegExp(`${name}, ${timecode(at).replace(".", "\\.")} to `);
    await hand.find(CLIPS, place);
    say(`Added "${name}", which says "${words}"`);
  };
  await add(label, 0);
  // It is dragged later with the mouse, which is taken back, and then moved and cut with the keys.
  const { x, y, width, height } = await hand.placeOf(CLIPS, /Name label/);
  const middle = { x: x + width / 2, y: y + height / 2 };
  await hand.drag(middle, { ...middle, x: middle.x + width / 2 });
  await hand.until("The moved label", async () =>
    (await hand.names(CLIPS)).some((name) => /Name label, 0:0[1-3]/.test(name)),
  );
  await hand.press("Control+z");
  await waitForClips(hand, "Took the drag back", [...fast, graphic(label, 0, 120)]);
  await goTo(hand, label.start);
  await hand.press("m");
  await goTo(hand, label.start + label.length);
  await hand.press("w");
  await add(title, title.start);
  await add(note, note.start);
  await goTo(hand, note.start + note.length);
  await hand.press("w");
  await add(card, card.start);
  const placed = [label, note, card].map((one) => graphic(one, one.start, one.length));
  const clips = [...fast, ...placed];
  const first = { ...title, words: "Morning crossing" };
  const done = [...clips, graphic(first, title.start, title.length)];
  await waitForClips(hand, "Added all four graphics", done);
  const saved = await savedProject(hand, folder);
  checkSettings(saved);

  // All of it is taken back and done again, one step after the other.
  const walk = async (name: "Undo" | "Redo", keys: string) => {
    const state = async () =>
      JSON.stringify([await hand.names(CLIPS), await hand.names(".tools button")]);
    let steps = 0;
    for (; !(await isOff(hand, name)); steps++) {
      const before = await state();
      await hand.press(keys);
      await hand.until(`${name}, step ${steps + 1}`, async () => (await state()) !== before);
    }
    return steps;
  };
  return {
    clips,
    title: (words: string) => graphic({ ...title, words }, title.start, title.length),
    async undoAndRedo() {
      const undone = await walk("Undo", "Control+z");
      if ((await hand.names(CLIPS)).length > 0)
        throw new Error("After the last undo there are clips.");
      const redone = await walk("Redo", "Control+y");
      if (undone !== redone) throw new Error(`Undid ${undone} steps, but did ${redone} again.`);
      await waitForClips(hand, `Took back ${undone} steps and did them again`, done);
      const again = await savedProject(hand, folder);
      if (JSON.stringify(again) !== JSON.stringify(saved)) {
        const both = `${JSON.stringify(saved)}\n${JSON.stringify(again)}`;
        throw new Error(`The project is not what it was before all was taken back:\n${both}`);
      }
    },
  };
}

/** Changes the words of a graphic, by its clip and the first of its settings. */
async function changeWords(hand: Hand, clip: RegExp, field: RegExp, words: string) {
  await hand.click(CLIPS, clip);
  await hand.press("Enter");
  await hand.until("The field for the words", async () => field.test(await hand.focused()));
  await hand.write(words);
}

/** Whether a graphic, as it is now, has been rendered. Asking changes nothing. */
async function isRendered({ command }: Opened, graphicId: string): Promise<boolean> {
  const { renderedUrl } = await command<GraphicPreview>("prepare_graphic", { graphicId });
  return renderedUrl !== null;
}

/** The graphics on the timeline, by the place where they start. */
function graphicsOf(project: Project): Map<number, string> {
  const clips = project.tracks.flatMap(({ clips }) => clips);
  return new Map(
    clips.flatMap(({ start, source }) =>
      source.type === "graphic" ? [[start, source.graphicId] as const] : [],
    ),
  );
}

async function waitForRenders(app: Opened, ids: Iterable<string>) {
  for (const id of ids) {
    await app.hand.until("The render of a graphic", () => isRendered(app, id), RENDER_LIMIT_MS);
  }
  say("All graphics are rendered");
}

/** Looks at the title while it is live. What was seen after its render had come does not count. */
async function lookLive(app: Opened, ffmpeg: string, graphicId: string): Promise<Photo[]> {
  const photos: Photo[] = [];
  for (const [frame, about] of [
    [MOVING, "a live graphic that opens"],
    [220, "a live graphic alone"],
    [262, "a live graphic over HDR footage"],
  ] as const) {
    const photo = await look(app.hand, ffmpeg, frame, about);
    if (await isRendered(app, graphicId)) {
      say("The title is rendered already, so this look is not known to be one at a live graphic");
      break;
    }
    photos.push(photo);
  }
  say(`The title was live at ${photos.length} of 3 looks: it was not rendered yet`);
  return photos;
}

/** On the stage, a render has taken the place of each live page. */
const waitForNoLivePage = (hand: Hand) =>
  hand.until("The render on the stage", async () =>
    hand.page.evaluate(() => document.querySelector(".stage-picture iframe") === null),
  );

/** Starts an export, and waits until it is at work. */
async function beginExport({ hand, answer }: Opened, file: string) {
  await hand.click("button", /^Export$/);
  await hand.click("button", /^Choose where to save$/);
  await answer("Export the video", file);
  await hand.until("The export at work", async () =>
    /Drawing the graphics|Putting the video together/.test(await hand.text("dialog")),
  );
}

async function endOfExport({ hand }: Opened, file: string) {
  let told = "";
  const end = await hand.until(
    "The end of the export",
    async () => {
      const [title = "", ...rest] = (await hand.text("dialog")).split("\n").filter(Boolean);
      const [doing = ""] = rest;
      if (doing !== told) say(`The export says: ${title}: ${doing}`);
      told = doing;
      const isOver = /ready|could not/.test(title);
      return isOver ? { isReady: title.includes("ready"), text: rest.join(" ") } : undefined;
    },
    RENDER_LIMIT_MS,
  );
  if (!end.isReady) throw new Error(`The export failed. The window says: ${end.text}`);
  if (!end.text.includes(file)) throw new Error(`It was not saved as ${file}, but: ${end.text}`);
  await hand.click("dialog button", /^Close$/);
}

/**
 * Presses the X twice while a video is being exported, and goes on working. An app whose window does
 * not answer ends by itself some time after the second press, so there is a long wait after each.
 */
async function pressTheXAndGoOn({ hand, pressTheX, checkRunning }: Opened) {
  const wait = longestLimit() + 2000;
  const refusals = await countRefusals(hand);
  const before = await shareDone(hand);
  for (const time of [1, 2]) {
    pressTheX();
    await hand.until(`The app's answer to the X, time ${time}`, async () => {
      return (await refusals()) === time;
    });
    await hand.until("The question", async () => {
      await checkQuestion(hand);
      return true;
    });
    say(`Pressed the X, time ${time}: the window asks about the export`);
    await sleep(wait);
    checkRunning();
    await checkQuestion(hand);
    say(`${wait / 1000} s later the app still runs, with one question`);
  }
  const after = await shareDone(hand);
  faults.check(
    after > before,
    `the export went on behind the question, from ${percent(before)} to ${percent(after)}`,
  );
  await answerQuestion(hand, /^Go on working$/);
  await hand.until("The end of the question", async () => {
    const titles = await hand.names("dialog[open] h2");
    return titles.join() === "Exporting the video";
  });
  say("Went on working");
}

/** Closes the app during an export all the same. No program and no file of it may be left. */
async function closeAnyway(app: Opened) {
  const { hand, appData } = app;
  const files = () => readdirSync(place).toSorted().join(", ");
  const programs = () => programsOf({ program, appData, home });
  const before = files();
  await beginExport(app, join(place, "Never finished.mp4"));
  const running = await hand.until("A program of the export", () => {
    const all = programs();
    return all.some((one) => /ffmpeg|chrome/i.test(basename(one))) ? all : undefined;
  });
  const during = files();
  say(`During the export these run: ${running.join(", ")}`);
  faults.check(during !== before, `the unfinished video is in its folder: ${during}`);
  app.pressTheX();
  await hand.until("The question", async () => {
    await checkQuestion(hand);
    return true;
  });
  const clock = Date.now();
  await app.end(() => answerQuestion(hand, /^Close anyway$/), CLOSE_LIMIT_MS);
  say(`"Close anyway" ended the app in ${((Date.now() - clock) / 1000).toFixed(1)} s`);
  let left = running;
  await until("The end of its programs", () => {
    left = programs();
    return left.length === 0;
  }).catch(() => {});
  faults.check(left.length === 0, `these programs are left: ${left.join(", ") || "none"}`);
  faults.check(files() === before, `these files are left: ${files()}`);
}

// ---- The test ----

/** The whole of it is in one line, because the first start prepares the second. */
async function test() {
  const target = join(place, "Zoë's film, Ingrid’s cut.mp4");
  const photos: Photo[] = [];
  let tools = {
    ffmpeg: process.env.MW_FFMPEG_PATH ?? "",
    ffprobe: process.env.MW_FFPROBE_PATH ?? "",
  };
  let folder = "";
  let clips: string[] = [];
  let video = new Map<number, Picture>();

  await withApp(async (app) => {
    const { hand, command } = app;
    await app.enlarge();
    await setUp(app);
    if (!isLinux) tools = downloadedPrograms(app.appData);
    const { ffmpeg } = tools;
    const files = makeMaterial(ffmpeg, join(place, "My footage"));
    const names = { phone: "", hdr: "", sound: "" };
    for (const [kind, file] of Object.entries(files)) {
      names[kind as keyof Material] = basename(file);
      say(`Made ${file}, ${statSync(file).size} bytes`);
    }

    await (await hand.find("input[type=text]", /^Name$/)).focus();
    await hand.write(PROJECT);
    await hand.click("button", /^Make project$/);
    await hand.find("button", new RegExp(`^Project ${PROJECT}$`));
    // The app shows the project first, and writes it into its list after that.
    folder = await hand.until("The project in the list of recent projects", async () => {
      const recent = await command<RecentProject[]>("recent_projects");
      return recent.find(({ name }) => name === PROJECT)?.folder;
    });
    say(`Made the project in ${folder}`);

    await importFiles(app, Object.values(files));
    await hand.until(
      "The lighter copies",
      async () => !(await hand.text(".media")).includes("Getting ready"),
      RENDER_LIMIT_MS,
    );
    const edits = await edit(app, names, folder);
    await edits.undoAndRedo();

    // The last change makes the title live. If its render comes before anybody has looked, the title
    // is changed once more.
    const { label, title } = GRAPHICS;
    let ids = new Map<number, string>();
    for (const end of ["", ".", "!", "?"]) {
      const headline = `${HEADLINE}${end}`;
      await changeWords(hand, /Opening title/, /^Headline/, headline);
      clips = [...edits.clips, edits.title(headline)];
      await waitForClips(hand, "Changed the headline", clips);
      ids = graphicsOf(await savedProject(hand, folder));
      photos.push(...(await lookLive(app, ffmpeg, ids.get(title.start) ?? "")));
      if (photos.length > 0) break;
    }
    if (photos.length === 0) {
      const why = "The live title never came to be seen before its render was there.";
      throw new Error(`${why} It is wrong, or the render is very quick.`);
    }

    await waitForRenders(app, ids.values());
    await goTo(hand, 220);
    await waitForNoLivePage(hand);
    photos.push(
      await look(hand, ffmpeg, MOVING, "a rendered graphic that opens"),
      await look(hand, ffmpeg, 220, "a rendered graphic alone"),
      await look(hand, ffmpeg, 262, "a rendered graphic over HDR footage"),
      await look(hand, ffmpeg, 270, "a graphic that fades out over HDR footage"),
      await look(hand, ffmpeg, 5, "footage alone, cropped"),
      await look(hand, ffmpeg, label.start + 50, "a rendered graphic over footage"),
      await look(hand, ffmpeg, 120, "footage alone, faster and whole"),
      await look(hand, ffmpeg, 248, "the title over HDR footage in its fade"),
      await look(hand, ffmpeg, 330, "a note over HDR footage"),
      await look(hand, ffmpeg, 430, "the card at the end"),
    );

    const clock = Date.now();
    await beginExport(app, target);
    await pressTheXAndGoOn(app);
    await endOfExport(app, target);
    say(
      `Exported in ${((Date.now() - clock) / 1000).toFixed(0)} s: ${statSync(target).size} bytes`,
    );
    if (pictures) copyFileSync(target, join(pictures, "video.mp4"));
    const wanted = new Set(photos.flatMap(({ frame }) => [frame - 1, frame, frame + 1]));
    video = await checkVideo(tools, target, wanted, faults);
    compare(photos, video);

    // The app dies two seconds after the last key.
    await changeWords(hand, /Call-out/, /^Text/, NEW_WORDS);
    await sleep(BEFORE_THE_END_MS);
    await app.kill();
    say(`The app was ended ${BEFORE_THE_END_MS / 1000} seconds after an edit`);
  });

  if (port) {
    // Until its browser has ended too, the next start would be reached through the old port.
    let answer = "";
    const isGone = () =>
      fetch(`http://127.0.0.1:${port}/json/version`)
        .then(async (response) => {
          answer = await response.text();
          return false;
        })
        .catch(() => true);
    try {
      await until("The end of the app's browser", isGone, BROWSER_LIMIT_MS);
    } catch (error) {
      throw new Error(`Port ${port} still answers: ${answer}`, { cause: error });
    }
    say("The browser of the app has ended");
  }

  await withApp(async (app) => {
    const { hand } = app;
    await app.enlarge();
    await hand.click("button", new RegExp(`^${PROJECT}`));
    const { words, name } = GRAPHICS.note;
    const changed = clips.map((clip) => clip.replace(`${words}, ${name}`, `${NEW_WORDS}, ${name}`));
    await waitForClips(hand, "Opened again after the crash", changed);
    const ids = graphicsOf(await savedProject(hand, folder));
    await waitForRenders(app, ids.values());
    await goTo(hand, 262);
    await waitForNoLivePage(hand);
    const again = await look(
      hand,
      tools.ffmpeg,
      262,
      "after the crash, a graphic over HDR footage",
    );
    compare([again], video);
    await closeAnyway(app);
  });

  if (faults.all.length > 0) throw new Error(`Wrong:\n${faults.all.join("\n")}`);
}

if (isLinux) {
  needPrograms("MW_CHROME_PATH", "MW_FFMPEG_PATH", "MW_FFPROBE_PATH");
} else {
  // With these the app would not download anything.
  for (const name of ["MW_CHROME_PATH", "MW_FFMPEG_PATH", "MW_FFPROBE_PATH"])
    delete process.env[name];
  const own = join(process.env.LOCALAPPDATA ?? "", "org.motionwright.desktop", "tools");
  rmSync(own, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
}
try {
  await test();
} catch (error) {
  // Also when there was no window to work in.
  report();
  throw error;
} finally {
  for (const folder of [place, home].filter(Boolean)) {
    try {
      rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
      // It must not stand in the place of what went wrong before.
      say(`Left ${folder} behind: ${error}`);
    }
  }
}
say(
  `The whole app works${isLinux ? "" : ", from its downloads on"}: to the video, through a crash, and closed during an export.`,
);

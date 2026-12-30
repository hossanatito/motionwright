// Checks the exported video from its first frame to its last, against what the edits should give.
import { spawnSync } from "node:child_process";
import { FOOTAGE, footageAt, GRAPHICS, isOpen, LENGTH, numberAt, SOUND } from "./film.ts";
import {
  BEEP_AT,
  BEEP_HZ,
  FRAMES_PER_SECOND,
  HEIGHT,
  MUSIC_HZ,
  MUSIC_PEAK,
  PATCHES,
  patchesOf,
  WIDTH,
} from "./material.ts";
import { colourAt, type Picture, readFrames, readNumber, shareOf } from "./pictures.ts";
import { beginnings, heightsOf, readSound } from "./sounds.ts";

/** So much of a graphic's place has its colour once it is open, and as good as nothing without it. */
const [ENOUGH, NOTHING] = [0.3, 0.002];

/** What was found wrong. All of it is wanted at once, as a run on the test computer takes long. */
export class Faults {
  readonly all: string[] = [];
  readonly #say: (line: string) => void;

  constructor(say: (line: string) => void) {
    this.#say = say;
  }

  check(isRight: boolean, about: string) {
    if (!isRight) this.all.push(about);
    this.#say(`${isRight ? "ok   " : "WRONG"} ${about}`);
  }

  /** The same for one thing in every frame. `wrong` says what is wrong, for those where it is. */
  checkAll(count: number, about: string, wrong: string[]) {
    const some = wrong.slice(0, 12).join("; ");
    const more = wrong.length > 12 ? ", and more" : "";
    this.check(
      count > 0 && wrong.length === 0,
      `${about}: ${count - wrong.length} of ${count} frames${some && ` (${some}${more})`}`,
    );
  }
}

/** Answers with the frames that were asked for, a quarter of the size. */
export async function checkVideo(
  { ffmpeg, ffprobe }: { ffmpeg: string; ffprobe: string },
  file: string,
  wanted: ReadonlySet<number>,
  faults: Faults,
): Promise<Map<number, Picture>> {
  checkStreams(ffprobe, file, faults);
  const kept = new Map<number, Picture>();
  const frames: Seen[] = [];
  const size = { width: WIDTH / 4, height: HEIGHT / 4 };
  await readFrames(ffmpeg, file, size, (picture, frame) => {
    frames.push(see(picture));
    if (wanted.has(frame)) kept.set(frame, { ...picture, data: picture.data.slice() });
  });
  checkFrames(frames, faults);
  checkSound(readSound(ffmpeg, file), faults);
  return kept;
}

/** The facts of the file itself, and that its frames follow each other evenly. */
function checkStreams(ffprobe: string, file: string, faults: Faults) {
  const ask = (...args: string[]) => {
    const { stdout, stderr, status } = spawnSync(
      ffprobe,
      ["-v", "error", "-of", "json", ...args, file],
      { encoding: "utf8", maxBuffer: 2 ** 26 },
    );
    if (status !== 0) throw new Error(`FFprobe could not read the video: ${stderr}`);
    return JSON.parse(stdout);
  };
  const { streams } = ask("-show_streams") as { streams: Record<string, string | number>[] };
  const [picture = {}, sound = {}] = ["video", "audio"].map((kind) =>
    streams.find(({ codec_type }) => codec_type === kind),
  );
  const say = (stream: (typeof streams)[number], wanted: Record<string, string | number>) => {
    const isRight = Object.entries(wanted).every(([name, value]) => stream[name] === value);
    const found = Object.keys(wanted).map((name) => `${name} ${stream[name]}`);
    faults.check(isRight, `the file has ${found.join(", ")}`);
  };
  say(picture, {
    ...{ codec_name: "h264", pix_fmt: "yuv420p", width: WIDTH, height: HEIGHT },
    ...{ color_space: "bt709", color_transfer: "bt709", color_primaries: "bt709" },
  });
  say(sound, { codec_name: "aac", sample_rate: "48000", channels: 2 });
  faults.check(streams.length === 2, `the file has ${streams.length} streams, one of each kind`);
  const seconds = LENGTH / FRAMES_PER_SECOND;
  for (const { codec_type: kind, duration } of [picture, sound]) {
    const isRight = Math.abs(Number(duration) - seconds) <= 1 / FRAMES_PER_SECOND;
    faults.check(isRight, `the ${kind} lasts ${duration} s of ${seconds}`);
  }

  const { packets } = ask("-select_streams", "v:0", "-show_entries", "packet=pts_time") as {
    packets: { pts_time: string }[];
  };
  const times = packets.map(({ pts_time }) => Number(pts_time)).sort((a, b) => a - b);
  const uneven = times.flatMap((time, frame) =>
    Math.abs(time - frame / FRAMES_PER_SECOND) > 0.001 ? [`frame ${frame} at ${time} s`] : [],
  );
  faults.checkAll(times.length, "each frame comes at its time", uneven);
}

/** What is known of one frame of the video. */
interface Seen {
  /** For each piece of footage, the number that stands in its place. */
  numbers: (number | undefined)[];
  /** How light the first square of the HDR footage's strip is, which is white. */
  white: number;
  /** For each graphic, how much of its place has its colour. */
  shares: number[];
  patches: Record<"phoneCropped" | "hdr", Record<string, number[]>>;
}

const graphics = Object.values(GRAPHICS);
const hdr = FOOTAGE.find(({ what }) => what === "hdr");

function see(picture: Picture): Seen {
  const patches = (which: "phoneCropped" | "hdr") =>
    Object.fromEntries(
      Object.entries(patchesOf(which)).map(([name, [x, y]]) => [name, colourAt(picture, x, y, 16)]),
    );
  const { x = 0, y = 0, square = 0 } = hdr?.strip ?? {};
  return {
    numbers: FOOTAGE.map(({ strip }) => readNumber(picture, strip)),
    white: Math.max(...colourAt(picture, x + square / 2, y + square / 2, square / 5)),
    shares: graphics.map(({ part, colour }) => shareOf(picture, part, colour)),
    patches: { phoneCropped: patches("phoneCropped"), hdr: patches("hdr") },
  };
}

function checkFrames(frames: Seen[], faults: Faults) {
  faults.check(frames.length === LENGTH, `the video has ${frames.length} frames of ${LENGTH}`);

  // Which picture of the footage each frame shows, or that there is none.
  const wrong = { shown: [] as string[], none: [] as string[], fade: [] as string[] };
  let [shown, none, faded] = [0, 0, 0];
  const whole = frames[(hdr?.start ?? 0) + (hdr?.fadeIn ?? 0)]?.white ?? 0;
  frames.forEach(({ numbers, white }, frame) => {
    const clip = footageAt(frame);
    if (!clip) {
      none++;
      const there = numbers.filter((number) => number !== undefined);
      if (there.length > 0) wrong.none.push(`${frame} shows ${there}`);
      return;
    }
    const since = frame - clip.start;
    if (since < clip.fadeIn) {
      faded++;
      const expected = (whole * since) / clip.fadeIn;
      if (Math.abs(white - expected) > 12) {
        wrong.fade.push(`${frame} is ${white.toFixed(0)} light, not ${expected.toFixed(0)}`);
      }
      // The first of them are too dark to read.
      if (since * 2 < clip.fadeIn) return;
    }
    shown++;
    const [number, expected] = [numbers[FOOTAGE.indexOf(clip)], numberAt(frame)];
    if (number !== expected) wrong.shown.push(`${frame} shows ${number}, not ${expected}`);
  });
  faults.checkAll(shown, "the right picture of the footage", wrong.shown);
  faults.checkAll(none, "no footage where there is none", wrong.none);
  faults.checkAll(faded, "the fade-in gets lighter evenly", wrong.fade);

  graphics.forEach((clip, n) => {
    const { name, start, length } = clip;
    const [missing, stray] = [[] as string[], [] as string[]];
    let [open, away] = [0, 0];
    frames.forEach(({ shares }, frame) => {
      const share = shares[n] ?? 0;
      const said = `${frame} has ${(share * 100).toFixed(1)}%`;
      if (frame < start || frame >= start + length) {
        away++;
        // Two graphics with one colour have different places, and the card covers all of them.
        if (share > NOTHING) stray.push(said);
      } else if (isOpen(clip, frame)) {
        open++;
        if (share < ENOUGH) missing.push(said);
      }
    });
    faults.checkAll(open, `"${name}" is there while it is open`, missing);
    faults.checkAll(away, `"${name}" is not there before or after`, stray);
  });

  checkColours(frames, faults);
}

/** Colours as they were filmed. HDR becomes ordinary colours, so there it is only about the same. */
function checkColours(frames: Seen[], faults: Faults) {
  const write = (colours: Record<string, number[]> = {}) =>
    Object.entries(colours)
      .map(([name, levels]) => `${name} ${levels.map(Math.round).join("/")}`)
      .join(", ");
  const phone = frames[5]?.patches.phoneCropped ?? {};
  const isAsFilmed = Object.entries(PATCHES).every(([name, rgb]) =>
    [rgb >> 16, (rgb >> 8) & 255, rgb & 255].every(
      (level, n) => Math.abs((phone[name]?.[n] ?? -99) - level) <= 10,
    ),
  );
  faults.check(isAsFilmed, `the phone's colours are ${write(phone)}`);

  const evening = frames[350]?.patches.hdr ?? {};
  const isMostly = (name: string, n: number) => {
    const levels = evening[name] ?? [];
    const others = levels.filter((_, other) => other !== n);
    return others.every((level) => (levels[n] ?? 0) > level + 40);
  };
  const grey = evening.grey ?? [];
  const isGrey =
    Math.max(...grey) - Math.min(...grey) <= 6 && grey.every((level) => level > 90 && level < 130);
  const isRight = isMostly("red", 0) && isMostly("green", 1) && isMostly("blue", 2) && isGrey;
  faults.check(isRight, `the colours of the HDR video are ${write(evening)}`);
}

/** The short sounds in the footage come when their pictures do, and the music is as loud as set. */
function checkSound(sound: Float32Array, faults: Faults) {
  const expected = FOOTAGE.filter(({ what }) => what === "phone").flatMap((clip) =>
    Array.from({ length: 10 }, (_, second) => {
      const gone =
        (((second + BEEP_AT) * FRAMES_PER_SECOND - clip.trimStart) * 100) / clip.speedPercent;
      return gone >= 0 && gone < clip.length ? [(clip.start + gone) / FRAMES_PER_SECOND] : [];
    }).flat(),
  );
  const heard = beginnings(heightsOf(sound, BEEP_HZ), 0.15);
  const isRight =
    heard.length === expected.length &&
    heard.every((time, n) => Math.abs(time - (expected[n] ?? 0)) <= 1 / FRAMES_PER_SECOND);
  const write = (times: number[]) => times.map((time) => time.toFixed(2)).join(" ");
  faults.check(isRight, `short sounds at ${write(heard)} s, wanted at ${write(expected)}`);

  const music = heightsOf(sound, MUSIC_HZ);
  const end = (SOUND.start + SOUND.length) / FRAMES_PER_SECOND;
  // Not at its very ends, where one hundredth of a second can be half full.
  const [during, after] = [music.slice(5, end * 100 - 5), music.slice(end * 100 + 5)];
  const [least, most] = [Math.min(...during), Math.max(...during)];
  const height = (MUSIC_PEAK * SOUND.volumePercent) / 100;
  faults.check(
    least > height * 0.85 && most < height * 1.15,
    `the music is from ${least.toFixed(3)} to ${most.toFixed(3)} high, wanted ${height}`,
  );
  faults.check(
    after.length > 0 && Math.max(...after) < 0.01,
    `after ${end} s the music is at most ${Math.max(...after).toFixed(4)} high`,
  );
}

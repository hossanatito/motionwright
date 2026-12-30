// The footage and the sound for the test of the whole app. Each picture carries its number as a
// strip of black and white squares, so that a picture of the window, or one of the exported video,
// tells which picture of the footage it shows.
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Rect, Strip } from "./pictures.ts";

/** A white square, so many bits with the highest first, and a black square. */
export const BITS = 11;

/** The size of the project that they are made for. */
export const WIDTH = 1920;
export const HEIGHT = 1080;
export const FRAMES_PER_SECOND = 30;

const PHONE_SECONDS = 10;
/**
 * The last moment with a picture. FFmpegs write the end of such a video up to one moment earlier or
 * later than that, and with this one it has the same number of whole frames each time.
 */
const LAST_MOMENT = 1190;
export const PHONE_FRAMES = 297;
/** A picture of the phone can come at any of so many moments a second, and has the moment's number. */
const MOMENTS = 120;
export const HDR_FRAMES = 120;
export const SOUND_FRAMES = 360;

/** The phone's video has a short sound in each second, this long after its beginning. */
export const BEEP_AT = 0.2;
/**
 * How high those sounds are, and the music, on the left and on the right: with whole waves in a
 * hundredth of a second. The two sides differ, so one cannot stand in for the other.
 */
export const BEEP_HZ = { left: 1000, right: 1400 };
export const MUSIC_HZ = { left: 300, right: 500 };
/** The highest point of the music's wave, where 1 is as loud as a file can be. */
export const MUSIC_PEAK = 0.25;

/** Four small squares. In HDR, the last is a grey of 18% and is seen a bit lighter. */
export const PATCHES = { red: 0xc03028, green: 0x30a048, blue: 0x3050c0, grey: 0x616161 };

/** Where things are in a picture that is drawn small and then enlarged. */
interface Drawing {
  width: number;
  height: number;
  /** One small pixel is so many large ones wide and high. */
  scale: number;
  strip: { x: number; y: number; square: number };
  /** One of six bars is seen at a time, so two pictures that follow each other are not alike. */
  bars: { x: number; y: number; width: number; height: number };
  /** Lines that are one large pixel thick, upright in one half and lying in the other. */
  lines: { x: number; y: number };
}

/** How wide and high the place with the lines is, in small pixels. */
const LINES = 12;

/** Upright, as it is seen. All that is drawn lies in the middle, which is left when it is cropped. */
const PHONE: Drawing = {
  ...{ width: 216, height: 384, scale: 5 },
  strip: { x: 6, y: 136, square: 8 },
  bars: { x: 108, y: 200, width: 18, height: 130 },
  lines: { x: 150, y: 150 },
};
const HDR: Drawing = {
  ...{ width: 240, height: 135, scale: 8 },
  strip: { x: 6, y: 5, square: 8 },
  bars: { x: 120, y: 75, width: 20, height: 55 },
  lines: { x: 150, y: 28 },
};

/** Where a place in a drawing is in the video, if the whole drawing fills it or is shown in it. */
function placeIn({ width, height }: Drawing, fit: "cover" | "contain") {
  const sizes = [WIDTH / width, HEIGHT / height] as const;
  const scale = fit === "cover" ? Math.max(...sizes) : Math.min(...sizes);
  return ({ x, y }: { x: number; y: number }) => ({
    x: WIDTH / 2 + (x - width / 2) * scale,
    y: HEIGHT / 2 + (y - height / 2) * scale,
    scale,
  });
}

function stripIn(drawing: Drawing, fit: "cover" | "contain"): Strip {
  const { x, y, scale } = placeIn(drawing, fit)(drawing.strip);
  return { x, y, square: drawing.strip.square * scale };
}

export const STRIPS = {
  phoneCropped: stripIn(PHONE, "cover"),
  phoneWhole: stripIn(PHONE, "contain"),
  hdr: stripIn(HDR, "cover"),
};

/** Where the two halves with fine lines are in the video, without their edges. */
function linesIn(drawing: Drawing): Rect[] {
  const { x, y, scale } = placeIn(drawing, "cover")(drawing.lines);
  const [half, high] = [(LINES / 2) * scale, LINES * scale];
  const inside = (value: number) => 2 * Math.round(value / 2);
  return [0, 1].map((n) => ({
    ...{ x: inside(x + n * half + 8), y: inside(y + 8) },
    ...{ width: inside(half - 16), height: inside(high - 16) },
  }));
}
/** Only where the footage fills the picture, as the lines would be too fine in a smaller one. */
export const FINE_LINES = { phone: linesIn(PHONE), hdr: linesIn(HDR) };

/** The moments at which the phone took a picture: 60 to 24 a second, and none for a third of one. */
export const phoneMoments = Array.from({ length: PHONE_SECONDS * MOMENTS }, (_, n) => n).filter(
  (n) =>
    n === LAST_MOMENT ||
    (n < LAST_MOMENT && n % (2 + (Math.floor(n / 90) % 4)) === 0 && !(n >= 600 && n < 640)),
);

/**
 * What a frame of the phone's video shows, counted in the frames of the project: the last picture
 * at or before its time, as docs/agreements/project-format.md says.
 */
export function phoneNumber(sourceFrame: number): number {
  const time = sourceFrame / FRAMES_PER_SECOND + 0.001;
  return phoneMoments.findLast((moment) => moment / MOMENTS <= time) ?? 0;
}

const colour = (rgb: number) => `0x${rgb.toString(16).padStart(6, "0")}`;

function box(x: number, y: number, width: number, height: number, rgb: number, when?: string) {
  const drawn = `drawbox=x=${x}:y=${y}:w=${width}:h=${height}:c=${colour(rgb)}:t=fill`;
  return when ? `${drawn}:enable='${when}'` : drawn;
}

/** The filters that draw it. `choose` leaves pictures out after they got their numbers. */
function draw(
  { width, height, strip, bars }: Drawing,
  {
    rate,
    seconds,
    white,
    choose,
  }: { rate: number; seconds: number; white: number; choose?: string },
): string {
  const { x, y, square } = strip;
  const bits = Array.from({ length: BITS }, (_, bit) => bit);
  return [
    `gradients=s=${width}x${height}:r=${rate}:d=${seconds}:n=2:c0=0x30506a:c1=0x6a7a50` +
      `:x0=0:y0=0:x1=${width}:y1=${height}:speed=0.00001:seed=1`,
    "format=gbrp",
    box(x, y, square * (BITS + 2), square, 0),
    box(x, y, square, square, white),
    ...bits.map((bit) =>
      box(
        ...([x + (bit + 1) * square, y, square, square, white] as const),
        `mod(floor(n/${2 ** (BITS - 1 - bit)}),2)`,
      ),
    ),
    ...Object.values(PATCHES).map((rgb, n) => box(x + n * 10, y + square + 2, 10, 10, rgb)),
    ...(choose ? [choose] : []),
    ...Array.from({ length: 6 }, (_, n) =>
      box(
        ...([bars.x + n * bars.width, bars.y, bars.width, bars.height, white] as const),
        `eq(mod(n,6),${n})`,
      ),
    ),
  ].join(",");
}

/** Where each patch has its middle in the video, and how far it goes to each side. */
export function patchesOf({ x, y, square }: Strip) {
  // The same distances as in `draw`, where a square is 8 small pixels.
  const small = square / 8;
  const place = (n: number) => ({
    ...{ x: x + (n * 10 + 5) * small, y: y + square + 7 * small },
    half: Math.min(16, 3 * small),
  });
  return { red: place(0), green: place(1), blue: place(2), grey: place(3) };
}

/** Adds the fine lines to a picture that has its full size, on its side if `isLying`. */
function drawLines(drawing: Drawing, white: number, isLying = false): string {
  const { scale, lines, height } = drawing;
  const side = LINES * scale;
  const level = `${white & 255}*mod(if(lt(${isLying ? "Y" : "X"},${side / 2}),X,Y),2)`;
  const [x, y] = isLying
    ? [(height - lines.y - LINES) * scale, lines.x * scale]
    : [lines.x * scale, lines.y * scale];
  return (
    `[plain];color=c=black:s=${side}x${side}:r=1:d=1,format=gbrp,` +
    `geq=r='${level}':g='${level}':b='${level}'[lines];` +
    `[plain][lines]overlay=x=${x}:y=${y}:format=gbrp:eof_action=repeat`
  );
}

export interface Material {
  phone: string;
  hdr: string;
  sound: string;
}

/** Makes the files. Their names have spaces and accents, as those of real files do. */
export function makeMaterial(ffmpeg: string, folder: string): Material {
  mkdirSync(folder, { recursive: true });
  const run = (...args: string[]) =>
    execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args], {
      stdio: ["ignore", "inherit", "inherit"],
    });
  const files = {
    phone: join(folder, "Ferry d'été.mp4"),
    hdr: join(folder, "Sunset às seis.mov"),
    sound: join(folder, "Harbour musik.wav"),
  };

  // A phone writes every video lying on its side, and beside it how it was held.
  const choose = `select='not(mod(n,2+mod(floor(n/90),4)))*not(between(n,600,639))*lt(n,${LAST_MOMENT})+eq(n,${LAST_MOMENT})'`;
  const look = { rate: MOMENTS, seconds: PHONE_SECONDS, white: 0xf0f0f0, choose };
  const beeps = Object.values(BEEP_HZ)
    .map((hertz) => `0.6*sin(2*PI*${hertz}*t)*lt(mod(t+${1 - BEEP_AT},1),0.04)`)
    .join("|");
  const lying = join(folder, "lying.mp4");
  const large = (drawing: Drawing, white: number, isLying?: boolean) =>
    `scale=iw*${drawing.scale}:ih*${drawing.scale}:flags=neighbor` +
    `${drawLines(drawing, white, isLying)},scale=flags=accurate_rnd`;
  run(
    ...["-f", "lavfi", "-i", `aevalsrc='${beeps}':s=48000:d=${PHONE_SECONDS}`],
    "-filter_complex",
    `${draw(PHONE, look)},transpose=1,${large(PHONE, look.white, true)}:out_color_matrix=bt709:out_range=tv,` +
      "format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709[v]",
    ...["-map", "[v]", "-map", "0:a", "-fps_mode", "vfr", "-c:v", "libx264"],
    ...["-preset", "veryfast", "-crf", "17", "-c:a", "aac", "-b:a", "192k", lying],
  );
  run("-display_rotation:v:0", "90", "-i", lying, "-c", "copy", "-map", "0", files.phone);
  rmSync(lying);

  // HLG, as phones film in HDR. White paper has 75% of the signal in it.
  const evening = {
    rate: FRAMES_PER_SECOND,
    seconds: HDR_FRAMES / FRAMES_PER_SECOND,
    white: 0xbfbfbf,
  };
  const marks = "colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc";
  run(
    "-filter_complex",
    `${draw(HDR, evening)},${large(HDR, evening.white)}:out_color_matrix=bt2020:out_range=tv,format=yuv420p10le[v]`,
    ...["-map", "[v]", "-c:v", "libx265", "-preset", "ultrafast", "-crf", "14"],
    ...["-x265-params", `log-level=none:${marks}`, "-color_range", "tv"],
    ...["-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc"],
    ...["-tag:v", "hvc1", files.hdr],
  );

  const music = Object.values(MUSIC_HZ)
    .map((hertz) => `${MUSIC_PEAK}*sin(2*PI*${hertz}*t)`)
    .join("|");
  const long = SOUND_FRAMES / FRAMES_PER_SECOND;
  run(
    ...["-f", "lavfi", "-i", `aevalsrc='${music}':s=48000:d=${long}`],
    ...["-c:a", "pcm_s16le", files.sound],
  );
  return files;
}

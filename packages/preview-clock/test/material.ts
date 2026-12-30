// Footage, graphics and sound for the tests in a browser. Each picture carries its frame number as
// a strip of black and white squares, so that a photograph of the screen tells which frame of each
// layer was really on it.
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** A white square, 12 bits with the highest first, and a black square. */
export const BITS = 12;
const SQUARES = BITS + 2;

export interface Look {
  width: number;
  height: number;
  framesPerSecond: number;
  seconds: number;
}

/** Where the strip of a layer is: each layer has its own row, so none hides another's. */
export const stripAt = ({ width, height }: { width: number; height: number }, row: number) => {
  const square = Math.floor(height / 24);
  return { x: Math.floor(width / 20), y: square * (2 + row * 3), square, width: square * SQUARES };
};

function stripFilter(look: Look, row: number): string {
  const { x, y, square } = stripAt(look, row);
  const box = (index: number, colour: string, when?: string) =>
    `drawbox=x=${x + index * square}:y=${y}:w=${square}:h=${square}:c=${colour}:t=fill` +
    (when ? `:enable='${when}'` : "");
  return [
    box(0, "white"),
    ...Array.from({ length: BITS + 1 }, (_, bit) => box(bit + 1, "black")),
    ...Array.from({ length: BITS }, (_, bit) =>
      box(bit + 1, "white", `mod(floor(n/${2 ** (BITS - 1 - bit)}),2)`),
    ),
  ].join(",");
}

/** Moving colours, as busy as footage is for a decoder. */
export async function makeFootage(ffmpeg: string, file: string, look: Look, row: number) {
  const { width, height, framesPerSecond, seconds } = look;
  const source = `gradients=s=${width}x${height}:r=${framesPerSecond}:n=4:speed=0.01:seed=${row + 7}`;
  const filter = `${source},format=yuv420p,noise=alls=6:allf=t,${stripFilter(look, row)}`;
  await run(ffmpeg, [
    ...["-v", "error", "-y", "-f", "lavfi", "-i", filter, "-t", String(seconds)],
    ...["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p"],
    ...["-g", String(framesPerSecond), "-sc_threshold", "0", "-movflags", "+faststart", file],
  ]);
}

/** A graphic as the engine renders it: a transparent video with a box that moves. */
export async function makeRender(ffmpeg: string, file: string, look: Look, row: number) {
  const { width, height, framesPerSecond, seconds } = look;
  const { x, y, square, width: strip } = stripAt(look, row);
  // The squares are drawn on a picture of their own, because drawing leaves transparency alone.
  const filter =
    `color=c=black@0:s=${width}x${height}:r=${framesPerSecond},format=yuva420p[clear];` +
    `color=c=black:s=${width}x${height}:r=${framesPerSecond},${stripFilter(look, row)},` +
    `crop=${strip}:${square}:${x}:${y},format=yuva420p[strip];` +
    `[clear][strip]overlay=${x}:${y}:format=yuv420,format=yuva420p`;
  await run(ffmpeg, [
    ...["-v", "error", "-y", "-filter_complex", filter, "-t", String(seconds)],
    ...["-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-deadline", "realtime", "-cpu-used", "8"],
    ...["-g", String(framesPerSecond), "-crf", "20", "-b:v", "0", file],
  ]);
}

/** Samples of two channels, from -1 to 1, as the WAV file that `sound_url` answers with. */
export function wavFile(samples: [Float32Array, Float32Array]): Buffer {
  const [left, right] = samples;
  const bytes = Buffer.alloc(44 + left.length * 4);
  bytes.write("RIFF", 0, "latin1");
  bytes.writeUInt32LE(36 + left.length * 4, 4);
  bytes.write("WAVEfmt ", 8, "latin1");
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(48_000, 24);
  bytes.writeUInt32LE(48_000 * 4, 28);
  bytes.writeUInt16LE(4, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36, "latin1");
  bytes.writeUInt32LE(left.length * 4, 40);
  for (let n = 0; n < left.length; n++) {
    bytes.writeInt16LE(Math.round((left[n] ?? 0) * 32767), 44 + n * 4);
    bytes.writeInt16LE(Math.round((right[n] ?? 0) * 32767), 46 + n * 4);
  }
  return bytes;
}

/** Even noise: a sample that is missing, doubled or late can be found anywhere in it. */
export async function makeNoise(file: string, seconds: number) {
  let random = 1;
  const next = () => {
    random = (random * 48271) % 2147483647;
    return (random / 2147483647 - 0.5) * 0.5;
  };
  const count = seconds * 48_000;
  const samples = [new Float32Array(count), new Float32Array(count)] as const;
  for (const channel of samples) for (let n = 0; n < count; n++) channel[n] = next();
  await writeFile(file, wavFile([samples[0], samples[1]]));
}

/** The page of a graphic. It draws its strip with plain elements, as graphics draw themselves. */
export async function makePage(
  folder: string,
  look: Look,
  row: number,
  followPage: string,
  /** From this frame on it never ends drawing. */
  loopsFrom = Infinity,
) {
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "follow-page.js"), followPage);
  const { x, y, square } = stripAt(look, row);
  const html = `<!doctype html><meta charset="utf-8">
<style>
  body { margin: 0; overflow: hidden; }
  i { position: absolute; top: ${y}px; width: ${square}px; height: ${square}px; }
  b { position: absolute; top: ${y + square * 1.2}px; width: ${square * 4}px; height: ${square}px;
      background: linear-gradient(90deg, #d9a05b, #2f7f93); border-radius: ${square / 3}px; }
</style>
<b></b>
<script type="module">
  import { followHost } from "./follow-page.js";
  const squares = Array.from({ length: ${SQUARES} }, (_, index) => {
    const square = document.createElement("i");
    square.style.left = ${x} + index * ${square} + "px";
    document.body.append(square);
    return square;
  });
  const box = document.querySelector("b");
  // With this Chrome keeps the page's process for a while when its frame is taken away. On some
  // systems it does so without it. A page of the same site that comes then is stopped, too.
  if (${loopsFrom !== Infinity}) addEventListener("pagehide", () => {});
  if (location.search === "?stays") addEventListener("beforeunload", () => {});
  // It hangs once it has drawn, so that nobody waits for it, and its process stays for a while.
  if (location.search === "?hangs") {
    addEventListener("pagehide", () => {});
    setTimeout(() => { for (;;); }, 1000);
  }
  // It keeps sending itself to a new address.
  if (location.search.startsWith("?wanders")) location.search = "?wanders" + Math.random();
  // It keeps writing itself anew where it is, and each time the browser says that it has loaded.
  if (location.search === "?rewrites") {
    setInterval(() => {
      document.open();
      document.write("again");
      document.close();
    }, 1);
  }
  // For a test that has to say why it failed.
  addEventListener("message", ({ data }) => parent.postMessage({ heard: data?.frame }, "*"));
  // As if the computer held up its process for so long.
  addEventListener("message", ({ data }) => {
    for (const end = performance.now() + (data?.nap ?? 0); performance.now() < end; );
  });
  const showFrame = (frame) => {
    while (frame >= ${loopsFrom});
    squares.forEach((square, index) => {
      const isWhite = index === 0 || (index <= ${BITS} && (frame >> (${BITS} - index)) & 1);
      square.style.background = isWhite ? "#fff" : "#000";
    });
    box.style.transform = "translateX(" + (frame % 300) * ${look.width / 400} + "px)";
  };
  // It has its first frame on its page while it waits for a picture.
  if (location.search === "?late") {
    showFrame(0);
    await new Promise((done) => setTimeout(done, 1500));
  }
  followHost({ length: ${look.seconds * look.framesPerSecond}, showFrame });
</script>`;
  await writeFile(join(folder, "index.html"), html);
}

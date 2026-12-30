// Listens to the sound of the exported video.
import { spawnSync } from "node:child_process";

const RATE = 48_000;
/** So many samples are looked at together: a hundredth of a second. */
const STEP = RATE / 100;

/** One side of a file's sound: 48,000 samples a second, from -1 to 1. */
export function readSound(ffmpeg: string, file: string, side: "left" | "right"): Float32Array {
  const { stdout, stderr, status } = spawnSync(
    ffmpeg,
    [
      ...["-v", "error", "-nostdin", "-i", file, "-map", "0:a:0"],
      ...[
        "-af",
        `pan=mono|c0=c${side === "left" ? 0 : 1}`,
        "-ar",
        String(RATE),
        "-f",
        "f32le",
        "pipe:1",
      ],
    ],
    { maxBuffer: 2 ** 28 },
  );
  if (status !== 0) throw new Error(`The sound of ${file} could not be read: ${stderr}`);
  return new Float32Array(
    stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.length),
  );
}

/** How high the wave of one tone is, in each hundredth of a second. It has whole waves in that. */
export function heightsOf(sound: Float32Array, hertz: number): number[] {
  const turn = (2 * Math.PI * hertz) / RATE;
  return Array.from({ length: Math.floor(sound.length / STEP) }, (_, step) => {
    let [across, up] = [0, 0];
    for (let n = 0; n < STEP; n++) {
      const sample = sound[step * STEP + n] ?? 0;
      across += sample * Math.cos(turn * n);
      up += sample * Math.sin(turn * n);
    }
    return (2 * Math.hypot(across, up)) / STEP;
  });
}

/** When a tone begins, in seconds: each time that it is heard after it was not. */
export function beginnings(heights: number[], least: number): number[] {
  return heights.flatMap((height, step) =>
    height >= least && (heights[step - 1] ?? 0) < least ? [step / 100] : [],
  );
}

// Sound with a click exactly at each whole second, over a quiet tone.

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { isMain, readOptions } from "./lib.mjs";

export const SAMPLE_RATE = 48000;
const TONE = { hertz: 220, level: 0.02 };
const CLICK = { hertz: 2000, level: 0.8, seconds: 0.02 };

/** One channel of samples from -1 to 1. */
export function soundSamples(seconds) {
  const samples = new Float32Array(seconds * SAMPLE_RATE);
  const clickLength = CLICK.seconds * SAMPLE_RATE;
  for (let index = 0; index < samples.length; index++) {
    const sinceSecond = index % SAMPLE_RATE;
    let value = TONE.level * Math.sin((2 * Math.PI * TONE.hertz * index) / SAMPLE_RATE);
    if (sinceSecond < clickLength) {
      // Starts at full strength, so its first sample is its start, then dies away.
      const strength = CLICK.level * (1 - sinceSecond / clickLength) ** 2;
      value += strength * Math.cos((2 * Math.PI * CLICK.hertz * sinceSecond) / SAMPLE_RATE);
    }
    samples[index] = value;
  }
  return samples;
}

function wavFile(samples) {
  const bytes = Buffer.alloc(44 + samples.length * 2);
  bytes.write("RIFF", 0, "latin1");
  bytes.writeUInt32LE(36 + samples.length * 2, 4);
  bytes.write("WAVEfmt ", 8, "latin1");
  bytes.writeUInt32LE(16, 16); // length of this header part
  bytes.writeUInt16LE(1, 20); // plain samples
  bytes.writeUInt16LE(1, 22); // one channel
  bytes.writeUInt32LE(SAMPLE_RATE, 24);
  bytes.writeUInt32LE(SAMPLE_RATE * 2, 28); // bytes a second
  bytes.writeUInt16LE(2, 32); // bytes a sample
  bytes.writeUInt16LE(16, 34); // bits a sample
  bytes.write("data", 36, "latin1");
  bytes.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((value, index) => bytes.writeInt16LE(Math.round(value * 32767), 44 + index * 2));
  return bytes;
}

export async function makeSound({ seconds, out }) {
  await mkdir(out, { recursive: true });
  const file = path.join(out, "sound.wav");
  await writeFile(file, wavFile(soundSamples(seconds)));
  return file;
}

if (isMain(import.meta.url)) await makeSound(readOptions());

// Turns the two ProRes masters into what the app plays and compares against:
// transparent WebM files, the exported video, and sample pictures from it.

import { mkdir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";

import { FPS } from "../graphics/shared/layout.js";
import { BT709_FILTER, BT709_TAGS, ffmpeg, isMain, readOptions } from "./lib.mjs";

const SAMPLE_FRAMES = [0, 45, 299, 450, 899, 1200, 1500, 1799];

/** The frames that are compared with the export, for a given length. */
export const sampleFramesFor = (seconds) => SAMPLE_FRAMES.filter((frame) => frame < seconds * FPS);

/** VP9 with transparency, which the app swaps in for the live page. */
export function makeWebm(master, file) {
  return ffmpeg([
    ...["-i", master, "-an", "-pix_fmt", "yuva420p"],
    ...["-c:v", "libvpx-vp9", "-crf", "20", "-b:v", "0", "-g", String(FPS)],
    ...["-deadline", "realtime", "-cpu-used", "5", "-row-mt", "1", "-tile-columns", "2"],
    ...["-auto-alt-ref", "0", ...BT709_TAGS, file], // libvpx cannot keep transparency with alternate reference frames
  ]);
}

/** Footage, then HyperFrames, then Remotion, with the sound. */
async function makeExport({ seconds, out, work }) {
  const layer = "overlay=format=yuv444p10:alpha=straight";
  const graph = `[0:v][1:v]${layer}[lower];[lower][2:v]${layer},format=yuv420p,${BT709_FILTER}[picture]`;
  await ffmpeg([
    ...["-i", path.join(out, "footage.mp4"), "-i", path.join(work, "hyperframes.mov"), "-i", path.join(work, "remotion.mov")],
    ...["-i", path.join(out, "sound.wav")],
    ...["-filter_complex", graph, "-map", "[picture]", "-map", "3:a", "-frames:v", String(seconds * FPS)],
    ...["-c:v", "libx264", "-preset", "medium", "-crf", "16", ...BT709_TAGS],
    ...["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", path.join(out, "export.mp4")],
  ]);
}

/** Writes `<frame>.png` for each sample frame, in ordinary screen colours. */
async function makeSamplePictures({ seconds, out }) {
  const folder = path.join(out, "export-frames");
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  const frames = sampleFramesFor(seconds);
  const wanted = frames.map((frame) => `eq(n,${frame})`).join("+");
  await ffmpeg([
    ...["-i", path.join(out, "export.mp4")],
    ...["-vf", `select='${wanted}',scale=in_color_matrix=bt709:in_range=tv:out_range=pc,format=rgb24`],
    ...["-fps_mode", "passthrough", path.join(folder, "sample-%d.png")],
  ]);
  const written = await readdir(folder);
  if (written.length !== frames.length) throw new Error(`Wrote ${written.length} sample pictures, not ${frames.length}`);
  for (const [index, frame] of frames.entries()) {
    await rename(path.join(folder, `sample-${index + 1}.png`), path.join(folder, `${frame}.png`));
  }
}

export async function exportAll(options) {
  const { out, work } = options;
  await Promise.all([
    makeWebm(path.join(work, "hyperframes.mov"), path.join(out, "hyperframes.webm")),
    makeWebm(path.join(work, "remotion.mov"), path.join(out, "remotion.webm")),
    makeExport(options).then(() => makeSamplePictures(options)),
  ]);
}

if (isMain(import.meta.url)) await exportAll(readOptions());

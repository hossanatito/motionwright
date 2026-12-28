// Checks a finished material folder and lists in plain words what is wrong:
//   node tools/check-material.mjs [folder] [--seconds 60]

import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { FPS, HEIGHT, MARKERS, WIDTH } from "../graphics/shared/layout.js";
import { MARKER_SIZE, readMarker } from "../graphics/shared/marker.js";
import { decodePicture, previewProblems } from "./check-preview.mjs";
import { sampleFramesFor } from "./export.mjs";
import { ROOT, ffmpeg, ffprobe, isMain } from "./lib.mjs";
import { SAMPLE_RATE } from "./make-sound.mjs";

const CLICK_LEVEL = 0.2;
const CLICK_LATE_BY = 0.005;
/** Least a solid pixel's transparency value may be, allowing for compression. */
const OPAQUE = 240;
/** FFmpeg's own VP9 reader drops transparency without a word; libvpx's keeps it. */
export const WITH_ALPHA = ["-c:v", "libvpx-vp9"];

/**
 * What is wrong with one channel of sound that should click at each whole second.
 * `startsAt` is when its first sample plays, in seconds of the picture.
 */
export function soundProblems(name, samples, frames, startsAt = 0) {
  const problems = [];
  const seconds = frames / FPS;
  const off = startsAt + samples.length / SAMPLE_RATE - seconds;
  if (Math.abs(off) > 1 / FPS) {
    problems.push(`${name}: it ends ${Math.abs(off * 1000).toFixed(0)} ms ${off > 0 ? "after" : "before"} the picture`);
  }

  const starts = [];
  let lastLoud = -Infinity;
  samples.forEach((value, index) => {
    if (Math.abs(value) < CLICK_LEVEL) return;
    if (index - lastLoud > SAMPLE_RATE / 10) starts.push(index);
    lastLoud = index;
  });
  if (starts.length !== Math.ceil(seconds)) {
    problems.push(`${name}: it has ${starts.length} clicks, not ${Math.ceil(seconds)}`);
    return problems;
  }
  starts.forEach((start, second) => {
    const late = startsAt + start / SAMPLE_RATE - second;
    if (Math.abs(late) > CLICK_LATE_BY) problems.push(`${name}: the click for second ${second} is ${(late * 1000).toFixed(1)} ms off`);
  });
  return problems;
}

async function decodeSound(file) {
  const bytes = await ffmpeg(["-i", file, "-vn", "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "f32le", "-"]);
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
}

/** When a file's sound starts. Decoding drops this wait, so it has to be asked for. */
async function soundStart(file) {
  const { streams } = await ffprobe(["-select_streams", "a:0", "-show_entries", "stream=start_time", file]);
  const start = Number(streams[0]?.start_time);
  return Number.isFinite(start) ? start : 0; // a WAV file gives none
}

/** Reads the asked layers' markers on every frame of a video, and checks that nothing shows through them. */
export async function markerProblems(name, file, layers, frames, decoder = []) {
  const { width, height } = MARKER_SIZE;
  const graph = [
    `[0:v]split=${layers.length}${layers.map((layer) => `[${layer}In]`).join("")}`,
    ...layers.map((layer) => `[${layer}In]crop=${width}:${height}:${MARKERS[layer].x}:${MARKERS[layer].y}[${layer}]`),
    `${layers.map((layer) => `[${layer}]`).join("")}${layers.length > 1 ? `vstack=inputs=${layers.length}` : "null"},format=rgba[strips]`,
  ].join(";");
  const data = await ffmpeg([
    ...[...decoder, "-i", file, "-filter_complex", graph, "-map", "[strips]"],
    ...["-fps_mode", "passthrough", "-f", "rawvideo", "-"],
  ]);

  const problems = [];
  const stripBytes = width * height * 4;
  const found = data.length / (stripBytes * layers.length);
  if (found !== frames) problems.push(`${name}: it has ${found} frames, not ${frames}`);
  layers.forEach((layer, index) => {
    const wrong = [];
    let seeThrough = 0;
    for (let frame = 0; frame < Math.min(found, frames); frame++) {
      const start = (frame * layers.length + index) * stripBytes;
      const strip = data.subarray(start, start + stripBytes);
      if (strip.some((value, offset) => offset % 4 === 3 && value < OPAQUE)) seeThrough++;
      const read = readMarker({ width, height, data: strip }, { x: 0, y: 0, width, height });
      if (read !== frame) wrong.push(`${read ?? "nothing readable"} on frame ${frame}`);
    }
    if (wrong.length > 0) {
      problems.push(`${name}: the ${layer} layer shows the wrong number on ${wrong.length} frames, first ${wrong.slice(0, 3).join(", ")}`);
    }
    if (seeThrough > 0) problems.push(`${name}: the ${layer} layer's marker strip is see-through on ${seeThrough} frames`);
  });
  return problems;
}

/** Transparent videos need clear, half-clear and solid parts on every sample frame. */
async function alphaProblems(name, file, sampleFrames) {
  const wanted = sampleFrames.map((frame) => `eq(n,${frame})`).join("+");
  const data = await ffmpeg([
    ...[...WITH_ALPHA, "-i", file, "-vf", `select='${wanted}',format=yuva420p,alphaextract,format=gray`],
    ...["-fps_mode", "passthrough", "-f", "rawvideo", "-"],
  ]);
  const problems = [];
  const pixels = WIDTH * HEIGHT;
  sampleFrames.forEach((frame, index) => {
    const alpha = data.subarray(index * pixels, (index + 1) * pixels);
    const share = (test) => alpha.reduce((count, value) => count + (test(value) ? 1 : 0), 0) / pixels;
    const clear = share((value) => value <= 2);
    const half = share((value) => value > 130 && value < 150);
    const solid = share((value) => value >= 253);
    if (alpha.length !== pixels || clear < 0.4 || half < 0.05 || solid < 0.005) {
      const percent = (value) => `${(value * 100).toFixed(1)}%`;
      problems.push(
        `${name}: transparency is wrong on frame ${frame} (${percent(clear)} clear, ${percent(half)} half-clear, ${percent(solid)} solid)`,
      );
    }
  });
  return problems;
}

async function videoProblems(name, file, codec, maxKeyframeGap) {
  const { streams, packets } = await ffprobe([
    ...["-select_streams", "v:0", "-show_streams", "-show_packets"],
    ...["-show_entries", "stream=codec_name,width,height,r_frame_rate,color_space,color_primaries,color_transfer:packet=pts_time,flags", file],
  ]);
  const problems = [];
  const [stream] = streams;
  if (stream.codec_name !== codec) problems.push(`${name}: it is ${stream.codec_name}, not ${codec}`);
  if (stream.width !== WIDTH || stream.height !== HEIGHT) problems.push(`${name}: it is ${stream.width}×${stream.height}`);
  if (stream.r_frame_rate !== `${FPS}/1`) problems.push(`${name}: it runs at ${stream.r_frame_rate} frames a second`);
  for (const tag of ["color_space", "color_primaries", "color_transfer"]) {
    if (stream[tag] !== "bt709") problems.push(`${name}: its ${tag} says ${stream[tag] ?? "nothing"}, not bt709`);
  }

  const inOrder = packets
    .map((packet) => ({ time: Number(packet.pts_time), key: packet.flags.startsWith("K") }))
    .sort((a, b) => a.time - b.time);
  // WebM counts in milliseconds, so a frame may sit up to 1 ms from its exact time.
  const late = inOrder.findIndex((packet, frame) => Math.abs(packet.time - frame / FPS) > 0.0011);
  if (late !== -1) problems.push(`${name}: frame ${late} is timed at ${inOrder[late].time} s, not ${(late / FPS).toFixed(3)} s`);
  const keys = inOrder.flatMap((packet, frame) => (packet.key ? [frame] : []));
  const gap = Math.max(...keys.map((frame, index) => (keys[index + 1] ?? inOrder.length) - frame));
  if (keys[0] !== 0 || gap > maxKeyframeGap) problems.push(`${name}: a keyframe comes only every ${gap} frames`);
  return problems;
}

async function samplePictureProblems(folder, sampleFrames) {
  const problems = [];
  const expected = sampleFrames.map((frame) => `${frame}.png`).sort();
  const files = (await readdir(folder)).sort();
  if (files.join() !== expected.join()) problems.push(`export-frames: it holds ${files.join(", ")}, not ${expected.join(", ")}`);
  for (const frame of sampleFrames.filter((wanted) => files.includes(`${wanted}.png`))) {
    const image = await decodePicture(path.join(folder, `${frame}.png`), { width: WIDTH, height: HEIGHT });
    for (const [layer, rect] of Object.entries(MARKERS)) {
      const read = readMarker(image, rect);
      if (read !== frame) problems.push(`export-frames/${frame}.png: the ${layer} layer shows ${read ?? "nothing readable"}`);
    }
  }
  return problems;
}

function manifestProblems(manifest) {
  const { seconds } = manifest;
  const expected = {
    ...{ seconds, fps: FPS, frames: seconds * FPS, width: WIDTH, height: HEIGHT },
    ...{ markers: MARKERS, sampleFrames: sampleFramesFor(seconds) },
  };
  return JSON.stringify(manifest) === JSON.stringify(expected) ? [] : ["manifest.json: it does not match what the tools make"];
}

const readManifest = async (folder) => JSON.parse(await readFile(path.join(folder, "manifest.json"), "utf8"));

/** Checks a folder; with `seconds`, also that the material is that long. */
export async function checkMaterial(folder, seconds) {
  const manifest = await readManifest(folder);
  if (seconds !== undefined && manifest.seconds !== Number(seconds)) {
    return [`manifest.json: it is ${manifest.seconds} seconds long, not ${seconds}`];
  }
  const { frames, sampleFrames } = manifest;
  const at = (name) => path.join(folder, name);

  const checks = {
    footage: async () => [
      ...(await videoProblems("footage.mp4", at("footage.mp4"), "h264", FPS)),
      ...(await markerProblems("footage.mp4", at("footage.mp4"), ["footage"], frames)),
    ],
    hyperframes: async () => [
      ...(await videoProblems("hyperframes.webm", at("hyperframes.webm"), "vp9", FPS)),
      ...(await markerProblems("hyperframes.webm", at("hyperframes.webm"), ["hyperframes"], frames, WITH_ALPHA)),
      ...(await alphaProblems("hyperframes.webm", at("hyperframes.webm"), sampleFrames)),
    ],
    remotion: async () => [
      ...(await videoProblems("remotion.webm", at("remotion.webm"), "vp9", FPS)),
      ...(await markerProblems("remotion.webm", at("remotion.webm"), ["remotion"], frames, WITH_ALPHA)),
      ...(await alphaProblems("remotion.webm", at("remotion.webm"), sampleFrames)),
    ],
    export: async () => [
      ...(await videoProblems("export.mp4", at("export.mp4"), "h264", Infinity)),
      ...(await markerProblems("export.mp4", at("export.mp4"), Object.keys(MARKERS), frames)),
      ...soundProblems("export.mp4 sound", await decodeSound(at("export.mp4")), frames, await soundStart(at("export.mp4"))),
    ],
    sound: async () => soundProblems("sound.wav", await decodeSound(at("sound.wav")), frames),
    pictures: () => samplePictureProblems(at("export-frames"), sampleFrames),
    previews: () => previewProblems(folder, manifest),
  };
  const results = await Promise.all(
    Object.entries(checks).map(([name, check]) =>
      check().catch((error) => [`${name}: could not be checked. ${error.message.trim()}`]),
    ),
  );
  return [...manifestProblems(manifest), ...results.flat()];
}

if (isMain(import.meta.url)) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { seconds: { type: "string" } } });
  const folder = path.resolve(positionals[0] ?? path.join(ROOT, "app", "public", "material"));
  const problems = await checkMaterial(folder, values.seconds).catch((error) => [`${folder}: could not be read. ${error.message}`]);
  if (problems.length > 0) {
    console.error(`The material is not right:\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
    process.exitCode = 1;
  } else {
    console.log(`The ${(await readManifest(folder)).seconds}-second material is complete and correct.`);
  }
}

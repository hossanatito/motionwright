// Makes everything the sync test plays:
//   node tools/build-material.mjs --seconds 60 --out app/public/material

import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { FPS, HEIGHT, MARKERS, WIDTH } from "../graphics/shared/layout.js";
import { bundlePreviews } from "./bundle-preview.mjs";
import { exportAll, sampleFramesFor } from "./export.mjs";
import { ROOT, readOptions, run } from "./lib.mjs";
import { makeFootage } from "./make-footage.mjs";
import { makeSound } from "./make-sound.mjs";

const PARTS = ["manifest.json", "footage.mp4", "sound.wav", "preview", "hyperframes.webm", "remotion.webm", "export.mp4", "export-frames"];

const options = readOptions();
const { seconds, out, work } = options;

async function timed(name, action) {
  const start = performance.now();
  await action();
  console.error(`${name}: done in ${((performance.now() - start) / 1000).toFixed(1)} s`);
}

/** Each engine renders in its own process, so the two can run side by side where the machine has the cores for it. */
const render = (script) =>
  run(process.execPath, [path.join(ROOT, "tools", script), "--seconds", String(seconds), "--work", work], { show: true });

/** Waits for every part, so a failure in one does not leave another running. */
async function all(parts) {
  const failed = (await Promise.allSettled(parts)).find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

async function renderBoth() {
  const hyperframes = () => timed("HyperFrames render", () => render("render-hyperframes.mjs"));
  const remotion = () => timed("Remotion render", () => render("render-remotion.mjs"));
  if (os.availableParallelism() >= 4) return all([hyperframes(), remotion()]);
  await hyperframes();
  await remotion();
}

await mkdir(out, { recursive: true });
await Promise.all(PARTS.map((part) => rm(path.join(out, part), { recursive: true, force: true })));

await all([
  timed("Footage", () => makeFootage(options)),
  timed("Sound", () => makeSound(options)),
  timed("Preview pages", () => bundlePreviews(options)),
  renderBoth(),
]);
await timed("Transparent videos and export", () => exportAll(options));

// Written last: a folder with a manifest is a finished one.
const manifest = {
  seconds,
  fps: FPS,
  frames: seconds * FPS,
  width: WIDTH,
  height: HEIGHT,
  markers: MARKERS,
  sampleFrames: sampleFramesFor(seconds),
};
await writeFile(path.join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.error(`Material written to ${out}`);

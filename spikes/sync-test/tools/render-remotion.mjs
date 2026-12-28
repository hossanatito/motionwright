// Renders the Remotion clip to a ProRes 4444 master with a transparent background.
//
// Remotion encodes with the FFmpeg that comes inside its own package: version 4
// has no setting for another one. MW_FFMPEG_PATH is used everywhere else.

import { mkdir } from "node:fs/promises";
import path from "node:path";

import { bundle } from "@remotion/bundler";
import { renderMedia, selectComposition } from "@remotion/renderer";

import { ROOT, chromePath, isMain, readOptions } from "./lib.mjs";

export async function renderRemotion({ seconds, work }) {
  await mkdir(work, { recursive: true });
  const serveUrl = await bundle({
    entryPoint: path.join(ROOT, "graphics", "remotion", "src", "index.ts"),
    rootDir: ROOT,
    outDir: path.join(work, "remotion-bundle"),
    enableCaching: false,
  });
  // An ordinary Chrome, not Remotion's own cut-down one: it must be told which.
  const chrome = { browserExecutable: chromePath(), chromeMode: "chrome-for-testing" };
  const inputProps = { seconds };
  const composition = await selectComposition({ serveUrl, id: "sync-test", inputProps, ...chrome });

  const output = path.join(work, "remotion.mov");
  let shown = -1;
  // No licenseKey is passed: with one, Remotion reports each render to its makers.
  await renderMedia({
    ...chrome,
    serveUrl,
    composition,
    inputProps,
    outputLocation: output,
    codec: "prores",
    proResProfile: "4444",
    imageFormat: "png",
    pixelFormat: "yuva444p10le",
    colorSpace: "bt709",
    muted: true,
    concurrency: 2,
    overwrite: true,
    onProgress: ({ progress }) => {
      const percent = Math.floor(progress * 10) * 10;
      if (percent > shown) console.error(`Remotion: ${(shown = percent)}%`);
    },
  });
  return output;
}

if (isMain(import.meta.url)) await renderRemotion(readOptions());

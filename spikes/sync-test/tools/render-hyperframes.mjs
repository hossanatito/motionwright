// Renders the HyperFrames composition to a ProRes 4444 master with a transparent background.

import path from "node:path";

import { FPS } from "../graphics/shared/layout.js";
import { prepareComposition } from "./bundle-preview.mjs";
import { chromePath, ffmpegPath, ffprobePath, isMain, readOptions } from "./lib.mjs";

export async function renderHyperframes({ seconds, work }) {
  // Set before HyperFrames loads: it reads these once.
  process.env.HYPERFRAMES_NO_TELEMETRY = "1";
  process.env.DO_NOT_TRACK = "1";
  process.env.HYPERFRAMES_FFMPEG_PATH = ffmpegPath();
  process.env.HYPERFRAMES_FFPROBE_PATH = ffprobePath();
  const { createConsoleLogger, createRenderJob, executeRenderJob, resolveConfig } = await import("@hyperframes/producer");

  const project = path.join(work, "hyperframes-project");
  await prepareComposition(project, seconds);

  const output = path.join(work, "hyperframes.mov");
  const job = createRenderJob({
    fps: { num: FPS, den: 1 },
    quality: "high",
    format: "mov",
    strictness: "strict",
    workers: 2,
    logger: createConsoleLogger("warn"),
    producerConfig: resolveConfig({ chromePath: chromePath() }),
  });
  let shown = -1;
  await executeRenderJob(job, project, output, (current) => {
    const percent = Math.floor(current.progress / 10) * 10;
    if (percent > shown) console.error(`HyperFrames: ${(shown = percent)}%`);
  });
  if (job.status !== "complete" || job.outcome === "completed_with_warnings") {
    throw new Error(`HyperFrames finished as ${job.status}, ${job.outcome}: ${JSON.stringify(job.warnings ?? job.error)}`);
  }
  return output;
}

if (isMain(import.meta.url)) await renderHyperframes(readOptions());

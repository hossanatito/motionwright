import { spawn } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import type {
  EngineContext,
  GraphicTarget,
  RenderFormat,
  RenderJob,
  RenderRequest,
  StillJob,
  StillRequest,
} from "@motionwright/engine-api";
import { type GraphicPage, withGraphic } from "./browser.ts";
import { type Job, runJob, throwIfCancelled } from "./job.ts";
import { buildPage } from "./page.ts";

export async function render(
  ctx: EngineContext,
  request: RenderRequest,
  { signal, progress }: RenderJob,
): Promise<{ frames: number }> {
  const { from, to, format, output, frameRate } = request;
  const total = to - from;
  return runJob(ctx, { signal, output }, async (job) => {
    // Not left to FFmpeg, which would keep the pictures already in a folder.
    await rm(output, { recursive: true, force: true });
    if (format === "png-sequence") await mkdir(output);
    const encoder = startFfmpeg(ctx, job, {
      // FFmpeg reads a % in a folder's name as part of the pattern, so it works inside the folder.
      cwd: format === "png-sequence" ? output : undefined,
      args: [
        ...["-f", "image2pipe", "-c:v", "png"],
        ...["-framerate", `${frameRate.num}/${frameRate.den}`, "-i", "pipe:0"],
        ...ENCODING[format],
        format === "png-sequence" ? "frame-%06d.png" : output,
      ],
    });
    let done = 0;
    await drawFrames(ctx, job, request, { from, to, fast: true }, async (picture) => {
      await encoder.write(picture);
      progress(++done, total);
    });
    await encoder.finish();
    return { frames: total };
  });
}

export async function still(
  ctx: EngineContext,
  request: StillRequest,
  { signal }: StillJob,
): Promise<void> {
  const { frame, output } = request;
  await runJob(ctx, { signal, output }, async (job) => {
    let picture: Uint8Array = new Uint8Array();
    await drawFrames(ctx, job, request, { from: frame, to: frame + 1 }, async (drawn) => {
      picture = drawn;
    });
    // Written once Chrome is done with. While Chrome is in use, its end drops the work at once,
    // and a write dropped half-way could still put the file there after it has been deleted.
    throwIfCancelled(job.signal);
    await writeFile(output, picture);
  });
}

/** Draws frames in order as PNG pictures with straight alpha. `fast` ones are larger. */
async function drawFrames(
  ctx: EngineContext,
  job: Job,
  target: GraphicTarget,
  { from, to, fast = false }: { from: number; to: number; fast?: boolean },
  take: (picture: Uint8Array) => Promise<void>,
): Promise<void> {
  const root = await buildPage(ctx, job.folder, target);
  await withGraphic(ctx, job, root, target, async (page) => {
    for (let frame = from; frame < to; frame++) {
      throwIfCancelled(job.signal);
      await page.evaluate(
        (n) => (globalThis as unknown as GraphicPage).motionwright.show(n),
        frame,
      );
      await take(await page.screenshot({ omitBackground: true, optimizeForSpeed: fast }));
    }
  });
}

/** Turns RGB into BT.709 video, and says so in the file. FFmpeg would use BT.601 and say nothing. */
const bt709 = (pixels: string) => [
  "-vf",
  [
    "scale=out_color_matrix=bt709:out_range=tv:flags=bicubic+accurate_rnd+full_chroma_int",
    `format=${pixels}`,
    "setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709",
  ].join(","),
  ...["-color_range", "tv", "-colorspace", "bt709"],
  ...["-color_primaries", "bt709", "-color_trc", "bt709"],
];

const ENCODING: Record<RenderFormat, string[]> = {
  prores4444: [...bt709("yuva444p10le"), "-c:v", "prores_ks", "-profile:v", "4444"],
  "webm-alpha": [
    ...bt709("yuva420p"),
    // Alternate reference frames cannot be used with transparency.
    ...["-c:v", "libvpx-vp9", "-auto-alt-ref", "0", "-crf", "18", "-b:v", "0"],
    ...["-deadline", "good", "-cpu-used", "4", "-row-mt", "1"],
  ],
  // The pictures go into the folder just as Chrome made them.
  "png-sequence": ["-c:v", "copy", "-start_number", "0"],
};

/** Starts FFmpeg reading from its standard input. It is stopped with the job. */
function startFfmpeg(
  ctx: EngineContext,
  job: Job,
  { args, cwd }: { args: string[]; cwd: string | undefined },
) {
  throwIfCancelled(job.signal);
  const ffmpeg = spawn(ctx.ffmpegPath, ["-v", "error", "-y", ...args], {
    cwd,
    stdio: ["pipe", "ignore", "pipe"],
    windowsHide: true,
  });
  let complaint = "";
  ffmpeg.stderr.on("data", (text) => {
    complaint += text;
  });
  // If FFmpeg goes away while it is being written to, `ended` says why.
  ffmpeg.stdin.on("error", () => {});

  /** Why FFmpeg failed, or nothing if it did not. Never rejects, so it can be left for later. */
  const ended = new Promise<Error | undefined>((done) => {
    const failed = (why: string) => new Error(`FFmpeg failed (${ctx.ffmpegPath}): ${why}`);
    ffmpeg.on("error", (error) => done(failed(error.message)));
    ffmpeg.on("close", (code) =>
      done(code === 0 ? undefined : failed(complaint.trim() || `it ended with ${code}`)),
    );
  });

  job.programs.push(ended);
  // FFmpeg does not heed a polite request while it waits for its next picture.
  job.signal.addEventListener("abort", () => ffmpeg.kill("SIGKILL"));

  return {
    async write(picture: Uint8Array) {
      const written = new Promise<undefined>((done) => {
        ffmpeg.stdin.write(picture, () => done(undefined));
      });
      const failure = await Promise.race([ended, written]);
      if (failure) throw failure;
    },
    async finish() {
      ffmpeg.stdin.end();
      const failure = await ended;
      if (failure) throw failure;
    },
  };
}

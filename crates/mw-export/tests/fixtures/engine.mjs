// A stand-in for the helper and its engine. It draws graphics whose frames show their own number,
// with FFmpeg and without Chrome. `RENDERS` names a file that gets a line for each render.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const jobs = new Map();

createInterface({ input: process.stdin })
  .on("line", (text) => {
    const { id, method, params } = JSON.parse(text);
    if (method === "helper/hello") {
      send({ id, result: { protocol: 1, helperVersion: "1.0.0", nodeVersion: process.version } });
    } else if (method === "engine/list") {
      const engineVersion = process.env.ENGINE_VERSION ?? "1";
      send({ id, result: [{ id: "fake", version: "1.0.0", engineVersion }] });
    } else if (method === "engine/render") {
      render(id, params);
    } else if (method === "job/cancel") {
      jobs.get(params.requestId)?.();
    } else {
      send({ id, result: null });
    }
  })
  .on("close", () => process.exit());

/** The frames as 8-bit 4:4:4 with straight alpha. What they show is in `src/look.json`. */
function draw(look, { size, scale, from, to }) {
  const [width, height] = [size.width * scale, size.height * scale];
  const frames = [];
  for (let frame = from; frame < to; frame++) {
    const planes = [0, 1, 2, 3].map((plane) => Buffer.alloc(width * height, plane % 3 ? 128 : 0));
    planes[0].fill(16);
    if (look.kind === "number") {
      // Ten bits, the highest first, in a band as high as a fifth of the picture.
      const [top, bottom] = [look.band, look.band + 1].map((n) => Math.round((n * height) / 5));
      for (let y = top; y < bottom; y++) {
        for (let bit = 0; bit < 10; bit++) {
          const [a, b] = [bit, bit + 1].map((n) => Math.round((n * width) / 10));
          planes[0].fill((frame >> (9 - bit)) & 1 ? 235 : 16, y * width + a, y * width + b);
        }
        planes[3].fill(255, y * width, (y + 1) * width);
      }
    } else if (look.kind === "wipe") {
      // White goes from left to right as far as the frame is.
      const end = Math.round((width * (frame + 1)) / look.length);
      for (let y = 0; y < height; y++) {
        planes[0].fill(235, y * width, y * width + end);
        planes[3].fill(255, y * width, y * width + end);
      }
    } else {
      // One colour, whose alpha goes from nothing on the left to all on the right.
      planes[0].fill(look.colour[0]);
      planes[1].fill(look.colour[1]);
      planes[2].fill(look.colour[2]);
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++)
          planes[3][y * width + x] = Math.round((255 * x) / (width - 1));
    }
    frames.push(...planes);
  }
  return { width, height, bytes: Buffer.concat(frames) };
}

function render(id, { engine, ctx, request }) {
  if (process.env.RENDERS) appendFileSync(process.env.RENDERS, `${JSON.stringify(request)}\n`);
  const fail = (code, message) => send({ id, error: { code, message } });
  if (engine !== "fake") return fail(-32603, `There is no engine called ${engine}.`);
  const look = JSON.parse(readFileSync(join(request.folder, "src", "look.json"), "utf8"));
  const total = request.to - request.from;
  if (look.kind === "broken") return fail(-32603, "The headline has no room.");
  if (look.kind === "waits" || look.kind === "stuck") {
    // It has begun to write, and goes on until it is told to stop.
    writeFileSync(request.output, "half a film");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    if (process.env.CHILD) writeFileSync(process.env.CHILD, String(child.pid));
    let done = 0;
    const work = setInterval(() => {
      done = Math.min(done + 1, total - 1);
      send({ method: "job/progress", params: { requestId: id, done, total } });
    }, 50);
    jobs.set(id, () => {
      clearInterval(work);
      if (look.kind === "stuck") {
        // The real helper waits so long before it gives up.
        setTimeout(() => fail(-32002, "The work may still be running."), 6000);
        return;
      }
      child.kill();
      rmSync(request.output);
      fail(-32001, "cancelled");
    });
    return;
  }
  const { width, height, bytes } = draw(look, request);
  const raw = `${request.output}.raw`;
  writeFileSync(raw, bytes);
  const { num, den } = request.frameRate;
  const bt709 = "range=tv:colorspace=bt709:color_trc=bt709:color_primaries=bt709";
  const args = ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "yuva444p"];
  args.push("-s", `${width}x${height}`, "-r", `${num}/${den}`, "-i", raw);
  args.push("-vf", `setparams=${bt709}`, "-c:v", "prores_ks", "-profile:v", "4444");
  args.push("-pix_fmt", "yuva444p10le", "-alpha_bits", "16", request.output);
  const child = spawn(ctx.ffmpegPath, args, { stdio: ["ignore", "ignore", "inherit"] });
  jobs.set(id, () => child.kill());
  child.on("exit", (code) => {
    rmSync(raw, { force: true });
    if (code !== 0) return fail(-32603, "FFmpeg failed.");
    send({ method: "job/progress", params: { requestId: id, done: total, total } });
    send({ id, result: { frames: total } });
  });
}

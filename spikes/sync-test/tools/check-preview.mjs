// Opens both preview pages the way the app does, in a sandboxed frame with no
// network, and checks that each shows the frames it is asked for.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { chromium } from "playwright-core";

import { readMarker } from "../graphics/shared/marker.js";
import { chromePath, ffmpeg } from "./lib.mjs";

/** What a preview page may load: its own scripts, and pictures and fonts written into it. */
export const PREVIEW_POLICY = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "font-src data:",
  "img-src 'self' data:",
].join("; ");

const ENGINES = ["hyperframes", "remotion"];
const BACKDROP = [0, 128, 96];

const listen = (handler) =>
  new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({ server, address: `http://127.0.0.1:${server.address().port}` }));
  });

async function serveGraphics(folder) {
  const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8" };
  return listen(async (request, response) => {
    try {
      const file = path.join(folder, path.normalize(new URL(request.url, "http://x").pathname));
      const body = await readFile(file);
      response.writeHead(200, {
        "content-type": types[path.extname(file)] ?? "application/octet-stream",
        "content-security-policy": PREVIEW_POLICY,
      });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
}

/** Runs in the host page: collects what the frame says and waits for one answer. */
function hostScript() {
  const heard = [];
  window.addEventListener("message", (event) => {
    if (event.source === document.querySelector("iframe")?.contentWindow && event.data?.mw === 1) heard.push(event.data);
  });
  window.waitFor = async (type, frame) => {
    const giveUpAt = performance.now() + 15_000;
    while (performance.now() < giveUpAt) {
      const problem = heard.find((message) => message.type === "problem");
      if (problem) throw new Error(problem.message);
      const answer = heard.find((message) => message.type === type && (frame === undefined || message.frame === frame));
      if (answer) return answer;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`no "${type}" message came`);
  };
  window.show = (frame) => {
    heard.length = 0;
    document.querySelector("iframe").contentWindow.postMessage({ mw: 1, type: "show", frame }, "*");
    return window.waitFor("shown", frame);
  };
}

export async function previewProblems(folder, manifest) {
  const problems = [];
  const graphics = await serveGraphics(path.join(folder, "preview"));
  const host = await listen((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><body style="margin:0;background:rgb(${BACKDROP})"><script>(${hostScript})()</script></body>`);
  });
  const scratch = await mkdtemp(path.join(os.tmpdir(), "sync-test-"));
  let browser;
  try {
    browser = await chromium.launch({ executablePath: chromePath() });
    for (const engine of ENGINES) {
      const page = await browser.newPage({ viewport: { width: manifest.width, height: manifest.height } });
      page.on("console", (message) => {
        if (message.type() === "error") problems.push(`${engine} preview: the page reported "${message.text().slice(0, 200)}"`);
      });
      page.on("request", (request) => {
        const own = [graphics.address, host.address, "data:", "blob:"].some((start) => request.url().startsWith(start));
        if (!own) problems.push(`${engine} preview: it asked for ${request.url()}`);
      });
      try {
        await page.goto(host.address);
        await page.evaluate(
          ([source, width, height]) => {
            const frame = document.createElement("iframe");
            frame.setAttribute("sandbox", "allow-scripts");
            frame.style.cssText = `position:absolute;border:0;width:${width}px;height:${height}px`;
            frame.src = source;
            document.body.append(frame);
          },
          [`${graphics.address}/${engine}/index.html`, manifest.width, manifest.height],
        );
        const ready = await page.evaluate(() => window.waitFor("ready"));
        if (ready.length !== manifest.frames) problems.push(`${engine} preview: it is ${ready.length} frames long, not ${manifest.frames}`);

        // Forward, backward, the badge's time, and the ends.
        for (const frame of [0, Math.min(45, manifest.frames - 1), 7, manifest.frames - 1, 1]) {
          await page.evaluate((wanted) => window.show(wanted), frame);
          const picture = path.join(scratch, `${engine}.png`);
          await page.screenshot({ path: picture });
          const image = await decodePicture(picture, manifest);
          const read = readMarker(image, manifest.markers[engine]);
          if (read !== frame) problems.push(`${engine} preview: asked for frame ${frame}, the picture shows ${read ?? "no readable number"}`);
          const corner = (manifest.width - 10 + 10 * manifest.width) * 4;
          if (BACKDROP.some((value, channel) => Math.abs(image.data[corner + channel] - value) > 2)) {
            problems.push(`${engine} preview: the background is not transparent on frame ${frame}`);
          }
        }
      } catch (error) {
        problems.push(`${engine} preview: ${error.message.split("\n")[0]}`);
      }
      await page.close();
    }
  } finally {
    await browser?.close();
    graphics.server.close();
    host.server.close();
    await rm(scratch, { recursive: true, force: true });
  }
  return problems;
}

export async function decodePicture(file, { width, height }) {
  const data = await ffmpeg(["-i", file, "-f", "rawvideo", "-pix_fmt", "rgba", "-"]);
  if (data.length !== width * height * 4) throw new Error(`${path.basename(file)} is not ${width}×${height}`);
  return { width, height, data };
}

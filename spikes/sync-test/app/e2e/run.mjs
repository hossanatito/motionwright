// Runs the built page in Chrome, with this script in the place of the Tauri program.
//
//   node app/e2e/run.mjs --material <folder with 4-second material>
//       checks the test itself: that it measures, and that it can fail
//   node app/e2e/run.mjs --material app/public/material --once <report.json>
//       runs it once and writes the report
//   --pictures <folder> also keeps every picture taken of the window

import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { chromium } from "playwright-core";
import { build } from "vite";

import { PREVIEW_POLICY } from "../../tools/check-preview.mjs";
import { chromePath, ffmpeg } from "../../tools/lib.mjs";

const { values: options } = parseArgs({
  options: { material: { type: "string", default: "app/public/material" }, once: { type: "string" }, pictures: { type: "string" }, window: { type: "string", default: "1900,1000" } },
});
const APP = path.resolve(import.meta.dirname, "..");
const MATERIAL = path.resolve(options.material);
const LAYERS = ["footage", "hyperframes", "remotion"];

/** The most the program sends in one answer, so that Chrome fetches videos here the way WebView2 will. */
const LARGEST_PART = 1024 * 1024;
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".wav": "audio/wav",
  ".png": "image/png",
};

/** Serves a folder with parts of files, as src-tauri does. `replace` may answer for a path first. */
async function serve(folder, headers, replace = {}) {
  const server = http.createServer(async (request, response) => {
    const name = path.normalize(new URL(request.url, "http://x").pathname).slice(1) || "index.html";
    try {
      const body = replace[name] ?? (await readFile(path.join(folder, name)));
      const type = { "content-type": TYPES[path.extname(name)] ?? "application/octet-stream", "accept-ranges": "bytes" };
      const asked = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
      if (!asked) return response.writeHead(200, { ...type, ...headers }).end(body);
      const from = Number(asked[1]);
      const to = Math.min(asked[2] ? Number(asked[2]) : Infinity, from + LARGEST_PART - 1, body.length - 1);
      return response.writeHead(206, { ...type, ...headers, "content-range": `bytes ${from}-${to}/${body.length}` }).end(body.subarray(from, to + 1));
    } catch {
      return response.writeHead(404, headers).end();
    }
  });
  await new Promise((resolve, reject) => server.on("error", reject).listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port };
}

/** The window's policy from src-tauri, with the addresses that stand in for the program's schemes here. */
const { csp } = JSON.parse(await readFile(path.join(APP, "../src-tauri/tauri.conf.json"), "utf8")).app.security;
const windowPolicy = (graphicPort, filesPort) =>
  Object.entries(csp)
    .map(([kind, sources]) => `${kind} ${sources}`)
    .join("; ")
    .replaceAll("http://graphic.localhost", `http://graphic.localhost:${graphicPort}`)
    .replaceAll("http://material.localhost", `http://material.localhost:${filesPort}`);

/**
 * Runs the test once and gives back its report.
 * `click` starts it with the button; otherwise it starts itself, as with `--auto`.
 */
async function runOnce({ material = MATERIAL, soundOutput = true, click = false, pages = {}, inPage, during } = {}) {
  const open = { "access-control-allow-origin": "*" };
  const graphic = await serve(path.join(material, "preview"), { ...open, "content-security-policy": PREVIEW_POLICY }, pages);
  const files = await serve(material, open);
  const app = await serve(path.join(APP, "dist"), { "content-security-policy": windowPolicy(graphic.port, files.port) });
  const browser = await chromium.launch({
    executablePath: chromePath(),
    // A real 125% scale, as many laptops have. Playwright's own pretended scale cuts off the graphics' frames.
    args: ["--autoplay-policy=no-user-gesture-required", "--force-device-scale-factor=1.25", `--window-size=${options.window}`],
  });
  try {
    const page = await browser.newPage({ viewport: null });
    const complaints = [];
    page.on("console", (message) => message.type() === "error" && complaints.push(`${message.text()} ${message.location().url}`));
    page.on("pageerror", (error) => complaints.push(error.message));

    let saved;
    let pictures = 0;
    const finished = new Promise((resolve) => {
      page.exposeFunction("syncTestFinish", resolve);
    });
    await page.exposeFunction("syncTestCapture", async () => {
      const picture = await page.screenshot({ animations: "allow", caret: "initial" });
      if (options.pictures) await writeFile(path.join(options.pictures, `${String(++pictures).padStart(3, "0")}.png`), picture);
      return picture.toString("base64");
    });
    await page.exposeFunction("syncTestSave", (json) => {
      saved = JSON.parse(json);
      return "a file";
    });
    await page.addInitScript(
      ({ auto, graphicPort, filesPort, soundOutput }) => {
        if (window !== window.top) return;
        window.syncTestHost = {
          auto,
          graphicAddress: `http://graphic.localhost:${graphicPort}/`,
          materialAddress: `http://material.localhost:${filesPort}/`,
          machineInfo: async () => ({ cpu: "test", memoryGb: 1, os: "test", webview: navigator.userAgent, soundOutput }),
          capture: async () => Uint8Array.from(atob(await window.syncTestCapture()), (letter) => letter.charCodeAt(0)).buffer,
          saveReport: (json) => window.syncTestSave(json),
          finish: (code) => window.syncTestFinish(code),
        };
      },
      { auto: !click, graphicPort: graphic.port, filesPort: files.port, soundOutput },
    );
    if (inPage) await page.addInitScript(inPage);
    await page.goto(`http://app.localhost:${app.port}/`);
    if (click) {
      await page.getByRole("button", { name: "Start the test" }).click();
      await page.getByRole("button", { name: "Save result" }).click({ timeout: 600_000 });
      await page.getByText("Saved to a file").waitFor();
    } else {
      await during?.(page);
      assert.equal(await finished, 0);
    }
    return { report: saved, complaints };
  } finally {
    await browser.close();
    for (const { server } of [graphic, files, app]) server.close();
  }
}

const summary = ({ refreshHz, shownAt, verdict, invalidReasons, runs }) => ({
  ...{ verdict, refreshHz, shownAt, invalidReasons },
  ...Object.fromEntries(
    Object.entries(runs).map(([name, { pictureChecks, playingChecks, offMoments, ...run }]) => [
      name,
      { ...run, spreads: playingChecks.map((check) => check.spread).join(" "), different: pictureChecks.map((check) => check.differentShare).join(" "), firstOffMoments: offMoments.slice(0, 5) },
    ]),
  ),
});

/** Footage whose picture is 3 frames behind what its file says: every player will report it as on time. */
async function materialWithLateFootage() {
  const folder = await mkdtemp(path.join(os.tmpdir(), "sync-test-late-"));
  await cp(MATERIAL, folder, { recursive: true });
  const { frames } = JSON.parse(await readFile(path.join(MATERIAL, "manifest.json"), "utf8"));
  await ffmpeg([
    ...["-i", path.join(MATERIAL, "footage.mp4"), "-vf", "tpad=start=3:start_mode=clone", "-frames:v", String(frames)],
    ...["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-g", "30", path.join(folder, "footage.mp4")],
  ]);
  assert.ok((await stat(path.join(folder, "footage.mp4"))).size > 0);
  return folder;
}

const behind = (check) => Math.max(check.markers.hyperframes, check.markers.remotion) - check.markers.footage;
const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

/** What must be true of any run that was measured from end to end. */
function assertMeasured(run, frames) {
  assert.deepEqual(run.problems, []);
  // Chrome may refresh a page that shows three 30-frame videos only 30 times a second.
  assert.ok(run.samples > frames / 2, `only ${run.samples} samples`);
  assert.ok(run.framesExpected > frames - 30 && run.framesExpected <= frames, `framesExpected is ${run.framesExpected}`);
  assert.ok(run.playingChecks.length >= 2, `only ${run.playingChecks.length} pictures while playing`);
  for (const { markers } of [...run.playingChecks, ...run.pictureChecks]) {
    for (const layer of LAYERS) assert.ok(Number.isInteger(markers[layer]), `${layer} could not be read: ${JSON.stringify(markers)}`);
  }
}

const checks = {
  "an ordinary run is measured, read and compared": async (manifest) => {
    const { report, complaints } = await runOnce({ click: true });
    console.log(JSON.stringify(summary(report), null, 2));
    assert.deepEqual(complaints, []);
    assert.deepEqual(report.invalidReasons, []);
    assert.equal(report.valid, true);
    assert.ok(report.machine.gpu.length > 0);
    for (const run of Object.values(report.runs)) {
      assertMeasured(run, manifest.frames);
      assert.deepEqual(run.pictureChecks.map((check) => check.frame), manifest.sampleFrames);
      assert.ok(Number.isFinite(run.soundDriftMs));
    }
    for (const { frame, markers, differentShare } of report.runs.swapped.pictureChecks) {
      assert.deepEqual(markers, { footage: frame, hyperframes: frame, remotion: frame });
      assert.ok(differentShare <= 0.01, `frame ${frame}: ${differentShare} of the picture differs`);
    }
    assert.ok(report.runs.swapped.playingChecks.every((check) => check.spread <= 1), "the swapped run's layers were apart in a picture");
  },

  "a layer that runs 3 frames late fails, and says so": async (manifest) => {
    const { report } = await runOnce({
      inPage: () => {
        // The footage tells the page it is 3 frames further than it is, so the page leaves it behind.
        const real = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime");
        Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {
          ...real,
          get() {
            return real.get.call(this) + (this.src.endsWith("footage.mp4") ? 0.1 : 0);
          },
        });
      },
    });
    console.log(JSON.stringify(summary(report), null, 2));
    assert.equal(report.verdict, "fail");
    for (const run of Object.values(report.runs)) {
      assertMeasured(run, manifest.frames);
      assert.equal(run.pass, false);
      assert.ok(run.worstGapFrames.footage >= 2);
      assert.ok(run.samplesOverOneFrame > run.samples / 2, "the delay was there on every refresh, but was not counted");
      assert.ok(run.playingChecks.some((check) => behind(check) >= 2), "no picture shows the delay");
    }
    // A machine short of time holds the rendered graphics back too, so only the live run is sure to show it throughout.
    assert.ok(median(report.runs.live.playingChecks.map(behind)) >= 2, "most pictures do not show the delay");
  },

  "a layer that claims to be on time but is not fails on the pictures": async () => {
    const material = await materialWithLateFootage();
    try {
      const { report } = await runOnce({ material });
      console.log(JSON.stringify(summary(report), null, 2));
      assert.equal(report.verdict, "fail");
      const { swapped } = report.runs;
      assert.ok(swapped.samplesOverOneFrame < swapped.samples / 2, "this footage should look fine by its own account");
      assert.ok(median(swapped.playingChecks.map(behind)) >= 2);
      assert.ok(swapped.pictureChecks.some((check) => check.markers.footage === check.frame - 3));
    } finally {
      await rm(material, { recursive: true, force: true });
    }
  },

  "a disturbed run counts for nothing, and one broken graphic does not stop the rest": async () => {
    const broken = '<!doctype html><script>parent.postMessage({ mw: 1, type: "problem", message: "It broke." }, "*")</script>';
    const { report } = await runOnce({
      soundOutput: false,
      pages: { "remotion/index.html": Buffer.from(broken) },
      during: async (page) => {
        await page.getByText("Playing rendered graphics").waitFor({ timeout: 120_000 });
        await page.evaluate(() => window.dispatchEvent(new Event("sync-test-minimised")));
        const browser = await page.context().newCDPSession(page);
        const { windowId } = await browser.send("Browser.getWindowForTarget");
        await browser.send("Browser.setWindowBounds", { windowId, bounds: { width: 1000, height: 700 } });
      },
    });
    console.log(JSON.stringify(summary(report), null, 2));
    assert.equal(report.verdict, "not-valid");
    assert.equal(report.valid, false);
    for (const words of [/no sound output/, /minimised/, /changed size/]) {
      assert.ok(report.invalidReasons.some((reason) => words.test(reason)), `no reason matches ${words}`);
    }
    assert.match(report.runs.live.problems.join(), /It broke/);
    assert.equal(report.runs.live.pass, false);
    assert.ok(report.runs.swapped.samples > 0);
    assert.equal(report.runs.swapped.soundDriftMs, null);
  },

  "a window that is no longer drawn ends the test and counts for nothing": async () => {
    const { report } = await runOnce({
      during: async (page) => {
        await page.getByText("Playing rendered graphics").waitFor({ timeout: 120_000 });
        await page.evaluate(() => {
          window.requestAnimationFrame = () => 0;
        });
      },
    });
    console.log(JSON.stringify(summary(report), null, 2));
    assert.equal(report.verdict, "not-valid");
    assert.ok(report.invalidReasons.some((reason) => /stopped being drawn/.test(reason)));
  },
};

await build({ configFile: path.join(APP, "vite.config.ts"), logLevel: "warn" });
if (options.once) {
  const { report, complaints } = await runOnce();
  await writeFile(options.once, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(summary(report), null, 2));
  if (complaints.length > 0) console.log("The page complained:", complaints);
} else {
  const manifest = JSON.parse(await readFile(path.join(MATERIAL, "manifest.json"), "utf8"));
  for (const [name, check] of Object.entries(checks)) {
    console.log(`\n# ${name}`);
    try {
      await check(manifest);
      console.log("ok");
    } catch (error) {
      process.exitCode = 1;
      console.log(`NOT OK: ${error.message}`);
    }
  }
}

// Runs the built page in Chrome, with this script in the place of the Tauri program.
//
//   node app/e2e/run.mjs --material <folder with 8-second material>
//       checks the test itself: that it measures, and that it can fail
//   node app/e2e/run.mjs --material app/public/material --once <report.json>
//       runs it once and writes the report
//   --only <words> runs only the checks with these words in their name
//   --pictures <folder> also keeps every picture taken of the window

import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { chromium } from "playwright-core";
import { build } from "vite";

import { PREVIEW_POLICY } from "../../tools/check-preview.mjs";
import { chromePath, ffmpeg } from "../../tools/lib.mjs";

const { values: options } = parseArgs({
  options: { material: { type: "string", default: "app/public/material" }, once: { type: "string" }, pictures: { type: "string" }, window: { type: "string", default: "1900,1000" }, only: { type: "string", default: "" } },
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
async function serve(folder, headers, replace = {}, answers = new Map()) {
  const server = http.createServer(async (request, response) => {
    const name = path.normalize(new URL(request.url, "http://x").pathname).slice(1) || "index.html";
    const asked = performance.now();
    response.on("finish", () => {
      const { count, slowestMs } = answers.get(name) ?? { count: 0, slowestMs: 0 };
      answers.set(name, { count: count + 1, slowestMs: Math.max(slowestMs, Math.round(performance.now() - asked)) });
    });
    try {
      const body = replace[name] ?? (await readFile(path.join(folder, name)));
      const type = { "content-type": TYPES[path.extname(name)] ?? "application/octet-stream", "accept-ranges": "bytes" };
      const part = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
      if (!part) return response.writeHead(200, { ...type, ...headers }).end(body);
      const from = Number(part[1]);
      const to = Math.min(part[2] ? Number(part[2]) : Infinity, from + LARGEST_PART - 1, body.length - 1);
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

const SOFTWARE_DECODING = "--disable-accelerated-video-decode";

/** What the program does for a page when it finds the cause: tells what its browser says of its players, and with which arguments that was started. */
async function tellOfPlayers(page) {
  const session = await page.context().newCDPSession(page);
  let events = [];
  for (const event of ["playerEventsAdded", "playerPropertiesChanged", "playerErrorsRaised"]) {
    session.on(`Media.${event}`, (data) => events.push({ event, data: JSON.stringify(data) }));
  }
  await page.exposeFunction("syncTestWatchPlayers", async () => {
    await session.send("Media.disable");
    events = [];
    await session.send("Media.enable");
  });
  await page.exposeFunction("syncTestPlayerEvents", () => events);
  const { arguments: started } = await session.send("Browser.getBrowserCommandLine");
  await page.exposeFunction("syncTestSoftwareArgument", () => started.includes(SOFTWARE_DECODING));
}

/**
 * Runs the test once and gives back its report.
 * With `cause`, a number of rounds and seconds, it finds the cause instead.
 * `click` starts it with the button; otherwise it starts itself, as with `--auto`.
 */
async function runOnce({ material = MATERIAL, soundOutput = true, click = false, pages = {}, files = {}, app: appFiles = {}, fileAnswers = null, inPage, during, cause = null, softwareArguments = [SOFTWARE_DECODING] } = {}) {
  const open = { "access-control-allow-origin": "*" };
  const graphic = await serve(path.join(material, "preview"), { ...open, "content-security-policy": PREVIEW_POLICY }, pages);
  const answers = new Map();
  const filesServer = await serve(material, open, files, answers);
  const app = await serve(path.join(APP, "dist"), { "content-security-policy": windowPolicy(graphic.port, filesServer.port) }, appFiles);
  // A real 125% scale, as many laptops have. Playwright's own pretended scale cuts off the graphics' frames.
  const browserArguments = ["--autoplay-policy=no-user-gesture-required", "--force-device-scale-factor=1.25", `--window-size=${options.window}`];
  if (cause) browserArguments.push("--enable-automation"); // Only then does Chrome tell its arguments.
  const browser = await chromium.launch({ executablePath: chromePath(), args: browserArguments });
  let software;
  try {
    const page = await browser.newPage({ viewport: null });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    const complaints = [];
    page.on("console", (message) => message.type() === "error" && complaints.push(`${message.text()} ${message.location().url}`));
    page.on("pageerror", (error) => complaints.push(error.message));

    let saved;
    let copied;
    let pictures = 0;
    const finished = new Promise((resolve) => {
      page.exposeFunction("syncTestFinish", resolve);
    });
    await page.exposeFunction("syncTestCapture", async () => {
      const picture = await page.screenshot({ animations: "allow", caret: "initial" });
      if (options.pictures) await writeFile(path.join(options.pictures, `${String(++pictures).padStart(3, "0")}.png`), picture);
      return picture.toString("base64");
    });
    await page.exposeFunction("syncTestFileAnswers", () => {
      fileAnswers?.();
      const given = [...answers].map(([file, answer]) => ({ file, ...answer, slowestWindowMs: 0 }));
      answers.clear();
      return given;
    });
    await page.exposeFunction("syncTestSave", (json) => {
      saved = JSON.parse(json);
      return "a file";
    });
    const setUp = async (page, role) => {
      if (cause) await tellOfPlayers(page);
      await page.addInitScript(
        ({ auto, graphicPort, filesPort, soundOutput, role, cause }) => {
          if (window !== window.top) return;
          window.syncTestHost = {
            auto,
            graphicAddress: `http://graphic.localhost:${graphicPort}/`,
            materialAddress: `http://material.localhost:${filesPort}/`,
            machineInfo: async () => ({ cpu: "test", memoryGb: 1, os: "test", webview: navigator.userAgent, soundOutput, soundMuted: true, onBattery: null }),
            capture: async () => Uint8Array.from(atob(await window.syncTestCapture()), (letter) => letter.charCodeAt(0)).buffer,
            fileAnswers: async () => window.syncTestFileAnswers?.() ?? [],
            watchWindowThread: async () => void (window.syncTestWatchedFrom = Date.now()),
            windowThreadWait: async () => {
              await window.syncTestFileAnswers?.();
              return { longestMs: 1, at: window.syncTestWatchedFrom + 500, count: 1 };
            },
            saveReport: (json) => window.syncTestSave(json),
            finish: (code) => window.syncTestFinish(code),
            role,
            autoCause: cause,
            watchPlayers: () => window.syncTestWatchPlayers(),
            playerEvents: () => window.syncTestPlayerEvents(),
            softwareArgument: () => window.syncTestSoftwareArgument(),
            inSoftwareWindow: (task) => window.syncTestInSoftwareWindow(task),
            nextTask: () => window.syncTestNextTask(),
            taskDone: (answer) => window.syncTestTaskDone(answer),
            keepAwake: async (on) => void (window.syncTestAwake = [...(window.syncTestAwake ?? []), on]),
            saveCause: (session, text) => window.syncTestSaveCause(text),
          };
        },
        { auto: !click, graphicPort: graphic.port, filesPort: filesServer.port, soundOutput, role, cause },
      );
    };
    await setUp(page, "main");

    // The second window has a browser of its own here too, started when it is first needed.
    let givenTask;
    let answered;
    const second = async () => {
      software = await chromium.launch({ executablePath: chromePath(), args: [...browserArguments, ...softwareArguments] });
      const page = await software.newPage({ viewport: null });
      await setUp(page, "software");
      await page.exposeFunction("syncTestNextTask", () => new Promise((resolve) => (givenTask = resolve)));
      await page.exposeFunction("syncTestTaskDone", (answer) => answered(answer));
      await page.goto(`http://app.localhost:${app.port}/`);
      await page.waitForFunction(() => !document.querySelector("[data-screen=test]").hidden);
    };
    await page.exposeFunction("syncTestInSoftwareWindow", async (task) => {
      if (!software) await second();
      while (!givenTask) await new Promise((resolve) => setTimeout(resolve, 20));
      const answer = new Promise((resolve) => (answered = resolve));
      givenTask(task);
      givenTask = undefined;
      return answer;
    });
    const savedTexts = [];
    await page.exposeFunction("syncTestSaveCause", (text) => {
      savedTexts.push(text);
      return "a file";
    });
    if (inPage) await page.addInitScript(inPage);
    await page.goto(`http://app.localhost:${app.port}/`);
    if (click) {
      await page.getByText("Windows' sound is off").waitFor();
      await page.getByRole("button", { name: cause ? "Find the cause" : "Start the test" }).click();
      await page.getByRole("button", { name: "Save result" }).click({ timeout: 600_000 });
      await page.getByText("Saved to a file").waitFor();
      await page.getByRole("button", { name: "Copy result" }).click();
      await page.getByText("Copied.").waitFor();
      copied = await page.evaluate(() => navigator.clipboard.readText());
    } else {
      await during?.(page);
      assert.equal(await finished, 0);
    }
    return { report: saved, copied, complaints, savedTexts, awake: await page.evaluate(() => window.syncTestAwake) };
  } finally {
    await browser.close();
    await software?.close();
    for (const { server } of [graphic, filesServer, app]) server.close();
  }
}

const summary = ({ refreshHz, shownAt, window, build, startedAt, verdict, invalidReasons, runs, jumpTest }) => ({
  ...{ verdict, refreshHz, shownAt, window, build, startedAt, invalidReasons: invalidReasons.map(({ reason }) => reason) },
  ...Object.fromEntries(
    Object.entries(runs).map(([name, { pictureChecks, playingChecks, offStretches: { first, ...stretches }, ...run }]) => [
      name,
      { ...run, videos: Object.values(run.videos).map((video) => video.events.length), files: run.files?.length, spreads: playingChecks.map((check) => check.spread).join(" "), different: pictureChecks.map((check) => check.differentShare).join(" "), offStretches: { ...stretches, first: first.slice(0, 5) } },
    ]),
  ),
  jumps: jumpTest && { problem: jumpTest.problem, times: jumpTest.jumps.map((jump) => [jump.loaded, jump.seekedMs, jump.firstFrameMs, jump.flowingMs].join(" ")) },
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

/** A graphic's page that is busy for `ms` when it is first asked to move, after all its warming up. */
async function graphicWith(name, ms) {
  const file = `${name}/index.html`;
  const page = await readFile(path.join(MATERIAL, "preview", file), "utf8");
  const script = `
    let last = -1;
    let held = null;
    let done = false;
    addEventListener("message", (event) => {
      if (event.data?.type !== "show" || done) return;
      const { frame } = event.data;
      // The warm-up moves one frame at a time, and then goes back to 0 twice.
      if (held === null && !(last === 0 && frame > 1)) return void (last = frame);
      event.stopImmediatePropagation();
      if (held === null) {
        setTimeout(() => {
          done = true;
          dispatchEvent(new MessageEvent("message", { data: held, source: parent }));
        }, ${ms});
      }
      held = event.data;
    });`;
  return { [file]: Buffer.from(page.replace("<head>", `<head><script>${script}</script>`)) };
}

const behind = (check) => Math.max(check.markers.hyperframes, check.markers.remotion) - check.markers.footage;
const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

/** What must be true of any run that was measured from end to end. */
function assertMeasured(run, frames, problem = undefined) {
  // Only the first: in a clip this short, a layer that is always late misses many of the frames too.
  assert.equal(run.problems[0], problem);
  assert.ok(run.samples > frames / 2, `only ${run.samples} samples`);
  assert.equal(run.measuredFrom + run.framesExpected, frames);
  assert.ok(run.framesExpected > frames - 150 && run.framesExpected <= frames, `framesExpected is ${run.framesExpected}`);
  assert.ok(run.playingChecks.length >= 2, `only ${run.playingChecks.length} pictures while playing`);
  for (const { clock, reported } of run.playingChecks) {
    assert.ok(reported.length > 0, "a picture without the layers' reports");
    assert.ok(clock.asked >= run.measuredFrom - 30 && clock.answered >= clock.asked, JSON.stringify(clock));
  }
  for (const { markers } of [...run.playingChecks, ...run.pictureChecks]) {
    for (const layer of LAYERS) assert.ok(Number.isInteger(markers[layer]), `${layer} could not be read: ${JSON.stringify(markers)}`);
  }
}

const checks = {
  "an ordinary run is measured, read and compared": async (manifest) => {
    const { report, copied, complaints } = await runOnce({ click: true });
    console.log(JSON.stringify(summary(report), null, 2));
    assert.deepEqual(complaints, []);
    assert.deepEqual(report.invalidReasons, []);
    assert.equal(report.valid, true);
    assert.ok(report.machine.gpu.length > 0);
    assert.match(copied, /^(Passed|Did not pass)/);
    assert.deepEqual(JSON.parse(copied.slice(copied.indexOf("\n{") + 1)), report);
    for (const run of Object.values(report.runs)) {
      assertMeasured(run, manifest.frames);
      assert.deepEqual(run.pictureChecks.map((check) => check.frame), manifest.sampleFrames);
      assert.ok(Number.isFinite(run.soundDriftMs));
      for (const video of Object.values(run.steering)) assert.ok(Math.abs(video.averageOffsetFrames) < 1, JSON.stringify(video));
      assert.deepEqual({ ...run.soundClicks, worstOffMs: 0 }, { expected: manifest.seconds - 1, heard: manifest.seconds - 1, worstOffMs: 0 });
      assert.ok(run.soundClicks.worstOffMs < 1);
    }
    assert.deepEqual(Object.values(report.runs).map(({ steering }) => Object.keys(steering)), [["footage"], LAYERS]);
    assert.deepEqual(Object.values(report.runs).map(({ videos }) => Object.keys(videos)), [["footage"], LAYERS]);
    for (const { videos, windowThread, leadInMs } of Object.values(report.runs)) {
      assert.ok(Math.abs(windowThread.ms - 500) < 100, JSON.stringify(windowThread));
      assert.ok(leadInMs < 1000, `measuring began after ${leadInMs} ms`);
      for (const { events, framesDecoded } of Object.values(videos)) {
        assert.ok(events.some(({ what }) => what === "playing"), JSON.stringify(events));
        assert.ok(framesDecoded >= manifest.frames * 0.9, `${framesDecoded} frames decoded`);
      }
    }
    const { jumps, footage, problem } = report.jumpTest;
    assert.equal(problem, null);
    assert.equal(jumps.length, 8);
    for (const { seekedMs, firstFrameMs, flowingMs } of jumps) assert.ok(seekedMs !== null && firstFrameMs >= 0 && flowingMs >= firstFrameMs, JSON.stringify(jumps));
    assert.equal(footage.events.filter(({ what }) => what === "seeked").length, 8);
    for (const { frame, markers, differentShare } of report.runs.swapped.pictureChecks) {
      assert.deepEqual(markers, { footage: frame, hyperframes: frame, remotion: frame });
      assert.ok(differentShare <= 0.01, `frame ${frame}: ${differentShare} of the picture differs`);
    }
  },

  "a layer that runs 3 frames late fails, and says so": async (manifest) => {
    const { report } = await runOnce({
      inPage: () => {
        // The footage tells the page it is 3 frames further than it is, so the clock starts ahead of it, and
        // while playing it cannot be moved or sped up: it is really late, says so, and steering does not help.
        const media = HTMLMediaElement.prototype;
        const [time, speed] = ["currentTime", "playbackRate"].map((name) => Object.getOwnPropertyDescriptor(media, name));
        const isFootage = (video) => video.src.endsWith("footage.mp4");
        Object.defineProperty(media, "currentTime", {
          ...time,
          get() {
            return time.get.call(this) + (isFootage(this) ? 0.1 : 0);
          },
          set(value) {
            if (!isFootage(this) || this.paused) time.set.call(this, value);
          },
        });
        Object.defineProperty(media, "playbackRate", {
          ...speed,
          set(value) {
            if (!isFootage(this)) speed.set.call(this, value);
          },
        });
      },
    });
    console.log(JSON.stringify(summary(report), null, 2));
    assert.equal(report.verdict, "fail");
    for (const run of Object.values(report.runs)) {
      assertMeasured(run, manifest.frames, "footage was not moving with the clock four seconds after it started.");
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
      for (const run of Object.values(report.runs)) assert.match(run.problems.join(), /Footage showed another frame than it reported/);
      assert.ok(swapped.samplesOverOneFrame < swapped.samples / 2, "this footage should look fine by its own account");
      assert.ok(median(swapped.playingChecks.map(behind)) >= 2);
      assert.ok(swapped.pictureChecks.some((check) => check.markers.footage === check.frame - 3));
    } finally {
      await rm(material, { recursive: true, force: true });
    }
  },

  "footage that stops for a moment catches up without a jump, and slow jumps are found by the extra check": async () => {
    const { report } = await runOnce({
      inPage: () => {
        // Each jump while playing takes 1.5 seconds, and the footage stands still once for 150 ms, early in each play.
        const media = HTMLMediaElement.prototype;
        const [time, seeking] = ["currentTime", "seeking"].map((name) => Object.getOwnPropertyDescriptor(media, name));
        const { play, pause } = media;
        const [playing, slow] = [new WeakSet(), new WeakSet()];
        const isFootage = (video) => video.src.endsWith("footage.mp4");
        media.play = function () {
          if (isFootage(this) && !playing.has(this)) {
            playing.add(this);
            const stop = (_now, { mediaTime }) => {
              if (mediaTime < 0.4) return this.requestVideoFrameCallback(stop);
              pause.call(this);
              setTimeout(() => playing.has(this) && !slow.has(this) && play.call(this), 150);
            };
            this.requestVideoFrameCallback(stop);
          }
          return play.call(this);
        };
        media.pause = function () {
          playing.delete(this);
          return pause.call(this);
        };
        Object.defineProperty(media, "seeking", { ...seeking, get() { return seeking.get.call(this) || slow.has(this); } });
        Object.defineProperty(media, "currentTime", {
          ...time,
          set(value) {
            if (!playing.has(this)) return time.set.call(this, value);
            slow.add(this);
            pause.call(this);
            setTimeout(() => {
              slow.delete(this);
              time.set.call(this, value);
              if (playing.has(this)) void play.call(this);
            }, 1500);
          },
        });
      },
    });
    console.log(JSON.stringify(summary(report), null, 2));
    const { steering, videos, worstGapFrames, offStretches } = report.runs.live;
    assert.equal(steering.footage.seeks, 0);
    assert.ok(videos.footage.events.some(({ what }) => what === "speed 1.5"), JSON.stringify(videos.footage.events));
    assert.ok(worstGapFrames.footage >= 2 && worstGapFrames.footage <= 8, `${worstGapFrames.footage} frames off`);
    assert.ok(offStretches.longestMs < 1000, JSON.stringify(offStretches));
    assert.equal(report.valid, true);
    const still = report.jumpTest.footage.events.filter(({ what }) => what === "stands still");
    assert.ok(still.length > 0 && still.every(({ decoded, dropped }) => decoded > 0 && dropped >= 0), JSON.stringify(report.jumpTest.footage));
    assert.ok(report.jumpTest.jumps.length > 0 && report.jumpTest.jumps.every(({ seekedMs, flowingMs }) => seekedMs >= 1500 && flowingMs >= 1500), JSON.stringify(report.jumpTest));
  },

  "a live page that answers its first moving frame late is waited for": async (manifest) => {
    const { report } = await runOnce({ pages: await graphicWith("hyperframes", 500) });
    console.log(JSON.stringify(summary(report), null, 2));
    const { live } = report.runs;
    assertMeasured(live, manifest.frames);
    // Usually measuring begins at about frame 11. This page answered 15 frames after it was first asked to move.
    assert.ok(live.measuredFrom >= 18, `measuring began at frame ${live.measuredFrom}`);
    // The first moment measured is not off. Later ones can be, on a computer busy with something else.
    assert.ok(live.offStretches.first.every(({ clock }) => clock > live.measuredFrom), "the late answer was measured");
  },

  "a live page that does not get moving fails its run by name": async () => {
    const { report } = await runOnce({ pages: await graphicWith("hyperframes", 4600) });
    console.log(JSON.stringify(summary(report), null, 2));
    const { live, swapped } = report.runs;
    assert.match(live.problems.join(), /HyperFrames was not moving with the clock/);
    assert.doesNotMatch(live.problems.join(), /Remotion|footage/);
    assert.equal(live.pass, false);
    assert.deepEqual(swapped.problems, []);
  },

  "sound without its clicks, or with one in the wrong place, fails": async (manifest) => {
    const clip = await readFile(path.join(MATERIAL, "sound.wav"));
    const second = (clip.length - 44) / manifest.seconds;
    const silent = Buffer.concat([clip.subarray(0, 44), Buffer.alloc(clip.length - 44)]);
    // Everything from second 2 on comes 100 ms late.
    const at = 44 + 1.5 * second;
    const late = Buffer.concat([clip.subarray(0, at), Buffer.alloc(second / 10), clip.subarray(at, clip.length - second / 10)]);
    const clicks = manifest.seconds - 1;
    for (const [sound, words] of [
      [silent, new RegExp(`${clicks} of its ${clicks} clicks were missing, first at second 1`)],
      [late, new RegExp(`${clicks - 1} of its ${clicks} clicks were missing, first at second 2[^]*${clicks - 1} clicks came at the wrong time, by up to 100 ms`)],
    ]) {
      const { report } = await runOnce({ files: { "sound.wav": sound } });
      console.log(JSON.stringify(summary(report), null, 2));
      assert.equal(report.verdict, "fail");
      for (const run of Object.values(report.runs)) assert.match(run.problems.join(" "), words);
    }
  },

  "a click check that cannot be loaded is not blamed on the speakers": async () => {
    const tap = (await readdir(path.join(APP, "dist/assets"))).find((name) => name.startsWith("click-tap"));
    const { report } = await runOnce({ app: { [`assets/${tap}`]: Buffer.from("not a script") } });
    console.log(JSON.stringify(summary(report), null, 2));
    assert.equal(report.verdict, "not-valid");
    assert.deepEqual(report.invalidReasons.map(({ reason }) => /own click check does not work/.test(reason)), [true]);
    assert.doesNotMatch(report.invalidReasons[0].advice, /speakers|Bluetooth/);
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
      assert.ok(report.invalidReasons.some(({ reason }) => words.test(reason)), `no reason matches ${words}`);
    }
    assert.ok(!report.invalidReasons.some(({ reason }) => /click check/.test(reason)), "the click check does not work without a sound output");
    assert.match(report.runs.live.problems.join(), /It broke/);
    assert.equal(report.runs.live.pass, false);
    assert.ok(report.runs.swapped.samples > 0);
    assert.equal(report.runs.swapped.soundDriftMs, null);
  },

  "trouble with the extra records and in the extra check leaves the result alone": async () => {
    const { report } = await runOnce({
      fileAnswers: () => {
        throw new Error("No answers.");
      },
      during: async (page) => {
        await page.getByText("Extra check").waitFor({ timeout: 120_000 });
        await page.waitForTimeout(3000);
        await page.evaluate(() => {
          window.requestAnimationFrame = () => 0;
        });
      },
    });
    console.log(JSON.stringify(summary(report), null, 2));
    assert.equal(report.valid, true);
    assert.deepEqual(report.invalidReasons, []);
    for (const run of Object.values(report.runs)) {
      assert.ok(run.samples > 0);
      assert.equal(run.files, null);
      assert.equal(run.windowThread, null);
    }
    assert.ok(report.jumpTest.jumps.length > 0, JSON.stringify(report.jumpTest));
    assert.match(report.jumpTest.problem, /window was covered/);
  },

  "footage that never starts in the extra check does not hold it up": async () => {
    const { report } = await runOnce({
      inPage: () => {
        // Each run plays the footage once to prepare it, once for measuring and once for pictures. The extra check prepares it too.
        const { play } = HTMLMediaElement.prototype;
        let plays = 0;
        HTMLMediaElement.prototype.play = function () {
          return this.src.endsWith("footage.mp4") && ++plays > 7 ? new Promise(() => {}) : play.call(this);
        };
      },
    });
    console.log(JSON.stringify(summary(report), null, 2));
    assert.equal(report.valid, true);
    assert.match(report.jumpTest.problem, /did not start to play/);
    assert.ok(report.jumpTest.footage);
  },

  "jumps already made are kept when the time for the whole test is up": async () => {
    const { report } = await runOnce({
      inPage: () => {
        const later = window.setTimeout;
        window.setTimeout = (act, ms, ...rest) => {
          if (ms === 8 * 60_000) window.syncTestTimeIsUp = act;
          return later(act, ms, ...rest);
        };
      },
      during: async (page) => {
        await page.getByText("Extra check").waitFor({ timeout: 120_000 });
        await page.waitForFunction(() => document.querySelector("#progress").value > 0.96, null, { timeout: 60_000 });
        await page.evaluate(() => window.syncTestTimeIsUp());
      },
    });
    console.log(JSON.stringify(summary(report), null, 2));
    assert.equal(report.valid, true);
    assert.ok(report.jumpTest.jumps.length > 0 && report.jumpTest.jumps.length < 8, JSON.stringify(report.jumpTest));
    assert.match(report.jumpTest.problem, /far too long/);
  },

  "finding the cause plays every way once, each with the decoder it should have": async () => {
    const { report, complaints, savedTexts, awake } = await runOnce({ cause: { rounds: 1, seconds: 4 } });
    console.log(savedTexts.at(-1));
    assert.deepEqual(complaints, []);
    assert.equal(report.stopped, null);
    assert.deepEqual([report.checks.now.argument, report.checks.software.argument], [false, true]);
    assert.equal(report.checks.software.decoder.hardware, false);
    assert.deepEqual(report.runs.map(({ kind }) => kind), ["live", "live-software", "rendered"]);
    for (const { footage, decoder, problem } of report.runs) {
      assert.equal(problem, null);
      assert.equal(decoder.name, "FFmpegVideoDecoder");
      assert.equal(footage.frozen, false);
      assert.ok(footage.watchedSeconds > 3 && footage.before.decodedPerSecond > 20, JSON.stringify(footage));
      assert.ok(footage.before.longestDecodeMs > 0);
      assert.ok(footage.refreshesPerSecond > 30);
    }
    // Once after each run, so that a closed window loses only the run in hand.
    assert.equal(savedTexts.length, 3);
    assert.deepEqual(savedTexts.map((text) => JSON.parse(text.slice(text.lastIndexOf("\n{") + 1)).runs.length), [1, 2, 3]);
    assert.deepEqual(awake, [true, false]);
  },

  "finding the cause sees footage freeze, leaves it alone and ends that run": async () => {
    const { report, savedTexts } = await runOnce({
      cause: { rounds: 1, seconds: 8 },
      inPage: () => {
        // In the main window's live runs the footage stops for good after two seconds, whatever is asked of it.
        const { play, pause } = HTMLMediaElement.prototype;
        HTMLMediaElement.prototype.play = function () {
          const stop = (_now, { mediaTime }) => {
            if (mediaTime >= 2) pause.call(this);
            else this.requestVideoFrameCallback(stop);
          };
          if (this.src.endsWith("footage.mp4") && document.querySelector("#stage iframe")) this.requestVideoFrameCallback(stop);
          return play.call(this);
        };
      },
    });
    console.log(savedTexts.at(-1));
    const [live, software, rendered] = report.runs;
    assert.equal(live.outcome, "frozen");
    assert.ok(Math.abs(live.footage.frozeAtSecond - 2) < 0.3, JSON.stringify(live.footage));
    assert.ok(live.footage.watchedSeconds < 5.6, `it was watched for ${live.footage.watchedSeconds} seconds`);
    const after = live.events.slice(live.events.findIndex(({ what }) => what === "left alone from here on"));
    assert.ok(after.length > 0 && after.every(({ what }) => !/^(jump|speed|seek)/.test(what)), JSON.stringify(live.events));
    assert.notEqual(software.outcome, "frozen");
    assert.notEqual(rendered.outcome, "frozen");
    assert.match(savedTexts.at(-1), /too few runs to compare; please run it once more/);
  },

  "finding the cause compares nothing when software decoding was not switched on, and says so on the screen": async () => {
    const { copied, savedTexts, complaints } = await runOnce({ cause: { rounds: 1, seconds: 4 }, softwareArguments: [], click: true });
    assert.deepEqual(complaints, []);
    assert.equal(copied, savedTexts.at(-1));
    assert.match(copied, /^Kind +Runs +Froze +Long stops +Longest stop +Decoded a second\n/);
    assert.match(copied, /This ended early\. Software decoding could not be switched on/);
    assert.deepEqual(JSON.parse(copied.slice(copied.lastIndexOf("\n{") + 1)).runs, []);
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
    assert.ok(report.invalidReasons.some(({ reason }) => /stopped being drawn/.test(reason)));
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
  for (const [name, check] of Object.entries(checks).filter(([name]) => name.includes(options.only))) {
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

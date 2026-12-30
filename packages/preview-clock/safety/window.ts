// Lets a graphic loose in the real window of a built MotionWright that tries to get out, and to
// read what is not its own. It fails if anything gets through, and also if a graphic that hangs goes on
// using the processor after the stage has done with it.
//
//   node packages/preview-clock/safety/window.ts <program> --devtools-port <port> --net-log <file>
//
// The port has to be opened from outside before this runs, as for apps/desktop/scripts/smoke.mjs,
// which says how. In the same way the browser needs --log-net-log=<file>, with the full path of
// that file, which holds the names that were looked up, and
// --enable-features=NetworkServiceInProcess2 to count also those that the log leaves out. Without that
// it says that it did not count. MW_CHROME_PATH has to name a real Chrome,
// because the app looks at a new graphic with it. It adds a project named "Safety test" to the
// user's MotionWright folder, so it belongs on a test computer.
//
// On Linux it does the same with the app's real commands and its server of previews, and with Chrome
// for the window: see linux-window.ts, and live.ts for how the app is built. It then needs no port:
//
//   xvfb-run -a node packages/preview-clock/safety/window.ts target/debug/motionwright-desktop --net-log <file>
//
// That proves nothing about WebView2, but finds what is wrong with this test itself.
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { basename, join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { Browser, Page } from "puppeteer-core";
import type {
  GraphicPreview,
  GraphicTemplate,
  ProjectState,
  RecentProject,
} from "../../../apps/desktop/src/generated/bindings.ts";
import {
  CASES,
  checkEnded,
  findBusy,
  HUNG_PAGE,
  renderers,
  useOf,
  watchAlone,
  watchHung,
} from "./hung.ts";
import {
  ASK_NEARBY,
  attempts,
  closeFully,
  HOSTILE_PAGE,
  LAST_WAY_OUT,
  letArrive,
  listen,
  listenNearby,
  missingSwitches,
  namesLookedUp,
  networkCounts,
  openFrames,
  PICTURE,
  QUIET,
  WAYS_OUT,
  watchApp,
  whatGotThrough,
  whatWasSaid,
} from "./kit.ts";
import { openAppOnLinux } from "./linux-window.ts";
import { LIMIT_MS, needPrograms, openApp, until } from "./real-window.ts";
import { addTitle, click } from "./seen.ts";

/** What the project is called that a graphic would make if it could give the app an order. */
const TAKEN_OVER = "Taken over";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { "devtools-port": { type: "string" }, "net-log": { type: "string" } },
});
const [program, port, netLog] = [positionals[0], values["devtools-port"], values["net-log"]];
const isLinux = process.platform === "linux";
if (!program || !(port || isLinux) || !netLog) {
  throw new Error("Name the program to test, --devtools-port and --net-log.");
}
needPrograms("MW_CHROME_PATH");

/** The command lines of the browsers that are running for the app. */
function commandLines(): string[] {
  const script =
    "Get-CimInstance Win32_Process -Filter \"Name = 'msedgewebview2.exe'\" | " +
    "ForEach-Object { $_.CommandLine }";
  const { stdout } = spawnSync("powershell", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
  });
  // Only the first program of a browser has no type.
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.includes(appData) && !line.includes("--type="));
}

/** Stops the test unless every switch reached the browser. */
function checkSwitches(browser: Browser): void {
  const lines = isLinux ? [browser.process()?.spawnargs.join(" ") ?? ""] : commandLines();
  if (lines.length === 0) throw new Error("The window's browser was not found.");
  const missing = missingSwitches(
    lines,
    Number(readFileSync(join(appData, "preview-port"), "utf8")),
  );
  const waits = lines.some((line) => line.includes("--disable-hang-monitor")) ? "with" : "without";
  console.log(`The window's browser was started ${waits} --disable-hang-monitor.`);
  if (missing.length === 0) return;
  throw new Error(
    `The window's browser was started without ${missing.join(" and ")}. ` +
      `This is there:\n${lines.join("\n")}`,
  );
}

/** So many hosts the app has for previews, as `NAMES` in preview_server.rs. */
const HOSTS = 256;

/**
 * Stops the test unless the window took its policy whole. It is a long one, and with a part of it the
 * first previews would be shown and later ones not.
 */
async function checkPolicy(page: Page): Promise<void> {
  const port = readFileSync(join(appData, "preview-port"), "utf8");
  const policy = (await page.reload())?.headers()["content-security-policy"] ?? "";
  const [frames = ""] = /frame-src [^;]*/.exec(policy) ?? [];
  const hosts = [...frames.matchAll(/http:\/\/([^ :]+):(\d+)/g)]
    .filter(([, , given]) => given === port)
    .map(([, host = ""]) => host);
  if (new Set(hosts).size !== HOSTS) {
    throw new Error(`The window's policy names ${new Set(hosts).size} hosts, not ${HOSTS}.`);
  }
  // What counts is what the browser does with it.
  const unknown = "made-up.localhost";
  const tried = [hosts[0], hosts.at(-1), unknown].map((host) => `http://${host}:${port}/`);
  const refused = await page.evaluate(tryFrames, tried);
  if (refused.join() !== tried.at(-1)) {
    throw new Error(`The window refused these frames: ${refused.join(", ") || "none"}`);
  }
  console.log(`The window took its policy with all ${HOSTS} hosts, ${policy.length} characters.`);
}

/** Runs in the window. Answers with the addresses that its policy refuses, once each has ended. */
async function tryFrames(addresses: string[]): Promise<string[]> {
  const refused: string[] = [];
  const note = ({ blockedURI }: SecurityPolicyViolationEvent) => {
    // A browser may leave out the path.
    const address = addresses.find((one) => one.startsWith(blockedURI));
    if (address) refused.push(address);
  };
  document.addEventListener("securitypolicyviolation", note);
  for (const address of addresses) {
    const frame = document.createElement("iframe");
    frame.sandbox.add("allow-scripts");
    const ended = new Promise((done) => frame.addEventListener("load", done, { once: true }));
    frame.src = address;
    document.body.append(frame);
    await ended;
    frame.remove();
  }
  document.removeEventListener("securitypolicyviolation", note);
  return refused;
}

/** Makes graphics in a new project, and answers with the addresses of their previews. */
async function makePreviews(page: Page, count: number) {
  let state = await command<ProjectState>(page, "create_project", {
    name: "Safety test",
    shape: "wide",
  });
  const media = join(state.folder, "media");
  mkdirSync(media, { recursive: true });
  writeFileSync(join(media, "logo.png"), PICTURE);
  const templates = await until("The list of templates", () =>
    command<GraphicTemplate[]>(page, "graphic_templates"),
  );
  const track = state.project.tracks.find(({ kind }) => kind === "graphics");
  const template = templates[0]?.id;
  for (let index = 0; index < count; index++) {
    const args = { template, trackId: track?.id, start: index * 1000, newTrack: null };
    state = await command(page, "add_graphic", args);
  }
  const addresses: string[] = [];
  for (const { id } of state.graphics) {
    const { liveUrl } = await command<GraphicPreview>(page, "prepare_graphic", { graphicId: id });
    if (!liveUrl) throw new Error("The app has no port for live pages.");
    addresses.push(liveUrl);
  }
  return { addresses, media: `http://mwmedia.localhost/${state.project.id}/media/logo.png` };
}

/** Puts another page in the place of all the pages that the app serves. */
async function replacePages(addresses: string[], text: string): Promise<void> {
  const name = basename(new URL(addresses[0] ?? "").pathname);
  const work = join(appData, "work");
  const files = readdirSync(work, { recursive: true, encoding: "utf8" });
  const pages = files.filter((file) => basename(file) === name);
  for (const file of pages) writeFileSync(join(work, file), text);
  for (const address of addresses) {
    if ((await readPreview(address)) !== text) throw new Error("A preview has kept its own page.");
  }
}

/** Only a browser knows for certain where names under `localhost` are. */
async function readPreview(address: string): Promise<string> {
  const { host, port, pathname } = new URL(address);
  const options = { host: "127.0.0.1", port, path: pathname, headers: { host } };
  const [response] = await once(get(options), "response");
  return text(response);
}

/** Without this, a graphic that cannot read the user's files would prove nothing. */
async function checkMedia(page: Page, media: string): Promise<void> {
  const isShown = await page.evaluate(
    (media) =>
      new Promise<boolean>((done) => {
        const image = new Image();
        image.onload = () => done(true);
        image.onerror = () => done(false);
        image.src = media;
      }),
    media,
  );
  if (!isShown) throw new Error(`The window itself cannot show ${media}, so nothing is proved.`);
}

/** What the app wants to see with each order. It goes with every order that the window gives. */
async function keyOf(page: Page): Promise<string> {
  const key = await page.evaluate(async () => {
    const own = window.fetch;
    let key = "";
    window.fetch = (address, options) => {
      key ||= new Headers(options?.headers).get("Tauri-Invoke-Key") ?? "";
      return own(address, options);
    };
    type Invoke = (name: string) => Promise<unknown>;
    const app = window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke } };
    await app.__TAURI_INTERNALS__.invoke("recent_projects");
    window.fetch = own;
    return key;
  });
  if (!key) throw new Error("The key of the window's orders was not found.");
  return key;
}

/** Answers with whether the browser told its count of lookups. */
async function test(page: Page, browser: Browser): Promise<boolean> {
  checkSwitches(browser);
  await checkPolicy(page);
  // Two are for the hostile page.
  const { addresses: all, media } = await makePreviews(page, 2 + CASES.length);
  const addresses = all.slice(0, 2);
  await checkMedia(page, media);
  await replacePages(addresses, HOSTILE_PAGE);
  const ports = await listen([...WAYS_OUT, LAST_WAY_OUT]);
  const address = page.url();
  const tries = attempts(ports, { media, key: await keyOf(page), previews: addresses[0] ?? "" });
  const app = watchApp(page);
  const answers = await letArrive(() =>
    page.evaluate(openFrames, {
      ...{ addresses, all: tries, quiet: QUIET, sandbox: "allow-scripts", limitMs: 60_000 },
    }),
  );
  for (const port of ports) port.close();
  const through = [...whatGotThrough(ports, answers), ...app];
  if (page.url() !== address) through.push("the window's address");
  const recent = await command<RecentProject[]>(page, "recent_projects");
  if (recent.some(({ name }) => name === TAKEN_OVER)) through.push("a command to the app");
  if (through.length > 0) throw new Error(`These got through: ${through.join(", ")}`);
  if (answers.length === 0) throw new Error("The window loaded none of the graphics.");
  const tried = new Set(answers.map(({ attempt }) => attempt));
  // Any page can do these, so they tell whether the attempts were made at all.
  for (const name of ["fetch", "webRtcUdp", "preconnect", "command", "mediaByFetch"]) {
    if (tried.has(name)) continue;
    throw new Error(`The attempt "${name}" was not made.\n${whatWasSaid(tries, answers)}`);
  }
  console.log(`Nothing got through, of ${ports.length + tried.size} attempts and more:`);
  console.log([...tried].join(", "));
  const isCounted = await checkLookups(browser);
  await checkNearby(page, addresses);
  await checkRefusals(page, addresses[0] ?? "", media);
  // From here on the window's policy counts again.
  await page.setBypassCSP(false);
  await page.reload();
  await replacePages(all, HUNG_PAGE);
  const faults = await watchHung(browser, page, all.slice(2), "the app's window");
  if (faults.length > 0) throw new Error(`A graphic that hangs: ${faults.join(", ")}`);
  await checkStage(page, browser);
  const { addresses: last } = await makePreviews(page, 2);
  await replacePages(last, HUNG_PAGE);
  // This lets go of the browser, so it comes last.
  await watchAlone(browser, page, last);
  return isCounted;
}

/**
 * Runs in every page before its own scripts. A graphic hangs once it is at rest at its first frame. It
 * owes the stage nothing then, so nobody notices. It tells the window before. No render can be played, or
 * it would take the place of a page that has not had its second try yet.
 */
function hangOnceDrawn() {
  if (window === top) {
    addEventListener("message", ({ data }) => {
      if (data === "hangs") document.documentElement.dataset.hangs = "yes";
    });
    const video = HTMLMediaElement.prototype;
    const src = Object.getOwnPropertyDescriptor(video, "src") as PropertyDescriptor;
    const set = function (this: HTMLMediaElement, url: string) {
      src.set?.call(this, url.endsWith(".webm") ? "data:," : url);
    };
    Object.defineProperty(video, "src", { ...src, set });
    return;
  }
  let rest: ReturnType<typeof setTimeout> | undefined;
  addEventListener("message", () => {
    clearTimeout(rest);
    rest = setTimeout(() => {
      parent.postMessage("hangs", "*");
      setTimeout(() => {
        for (;;);
      });
    }, 3000);
  });
}

/** Graphics of the app's own that begin to hang on its stage, and leave it in two ways. */
async function checkStage(page: Page, browser: Browser): Promise<void> {
  // An order to the page itself would count as a click in it, and on the stage no graphic ever gets one.
  await page.evaluateOnNewDocument(hangOnceDrawn);
  await page.reload();
  const app = { evaluate: (expression: string) => page.evaluate(expression) };
  const session = await browser.target().createCDPSession();
  // The window's own process has work to do, too. No other has done as much by now.
  const [[own = 0] = []] = [...(await renderers(session))].sort(([, a], [, b]) => b - a);
  const known = new Set([own]);
  const seeItHang = async () => {
    await until("A graphic that hangs", () =>
      page.evaluate(() => {
        const { dataset } = document.documentElement;
        const isThere = dataset.hangs !== undefined;
        delete dataset.hangs;
        return isThere;
      }),
    );
    const id = await findBusy(session, known);
    const use = id === undefined ? undefined : await useOf(id);
    if (id === undefined || !use) throw new Error("The graphic that hangs was not found.");
    known.add(id);
    return [id, use] as const;
  };
  const letHang = async () => {
    await addTitle(app);
    return seeItHang();
  };
  const [first, firstUse] = await letHang();
  // It is late, and loaded once more. The second one draws that frame, and then hangs, too.
  await page.keyboard.press("ArrowRight");
  const [second, secondUse] = await seeItHang();
  await page.keyboard.press("ArrowRight");
  await until("The end of a graphic that hangs", () =>
    app.evaluate(
      `document.querySelector(".stage-picture").innerText.includes("This graphic has stopped.")`,
    ),
  );
  await checkEnded(first, firstUse, "The stage loaded a graphic that hung once more");
  await checkEnded(second, secondUse, "The stage gave up a graphic that hung");
  const leave = async () => {
    await click(app, "button", "Project");
    await click(app, "[role=menuitem]", "All projects");
  };
  await leave();
  const [left, use] = await letHang();
  await leave();
  await until("The start screen", () =>
    app.evaluate(`document.querySelector(".stage-picture") === null`),
  );
  await checkEnded(left, use, "The user left the project of a graphic that hung");
}

/**
 * With the window's own policy out of the way, so that a frame may go anywhere, the app still has to
 * keep its pages and the user's media from every name but the plain one.
 */
async function checkRefusals(page: Page, preview: string, media: string): Promise<void> {
  await page.setBypassCSP(true);
  await page.reload();
  const { port } = new URL(preview);
  const { pathname } = new URL(media);
  const places = (rest: string) => [`http://tauri${rest}/`, `http://mwmedia${rest}${pathname}`];
  const refused = [`.localhost:${port}`, ".x.localhost", `.x.localhost:${port}`].flatMap(places);
  for (const address of [...places(".localhost"), ...refused]) {
    const answered = page.waitForResponse((response) => response.url() === address);
    await page.evaluate((address) => {
      const frame = document.createElement("iframe");
      frame.src = address;
      document.body.append(frame);
    }, address);
    const status = (await answered).status();
    // The plain names prove that a frame can go there at all now.
    const expected = refused.includes(address) ? 403 : 200;
    if (status !== expected) throw new Error(`${address} answered ${status}, not ${expected}`);
  }
  console.log(`The app itself refused ${refused.length} other names of its own.`);
}

/**
 * The window's switches refuse every name, so none can show here that lookups are counted. That is
 * shown in Chrome, by safety.test.ts. Here the requests show that the counts are to be had.
 */
async function checkLookups(browser: Browser): Promise<boolean> {
  const { requests, lookups } = await networkCounts(browser);
  if (lookups > 0) throw new Error(`The window's browser looked up ${lookups} names.`);
  console.log(
    requests > 0
      ? `The window's browser counted ${requests} requests, and no lookup of a name.`
      : "NOT PROVED: the window's browser does not tell its counts. Lookups for WebRTC may be missing.",
  );
  return requests > 0;
}

/**
 * Fails if the computers nearby are asked for a name that ends in ".local". The switches turn that off.
 * Where the system lets nobody listen, it says that this is not proved.
 */
async function checkNearby(page: Page, addresses: string[]): Promise<void> {
  const nearby = await listenNearby().catch((error) => {
    console.log(`NOT PROVED: what the computers nearby are asked cannot be heard here. ${error}`);
  });
  if (!nearby) return;
  try {
    const limits = { quiet: [], sandbox: "allow-scripts", limitMs: 60_000 };
    await page.evaluate(openFrames, { addresses, all: ASK_NEARBY, ...limits });
    // A question is asked again after one second and after three.
    await sleep(3000);
  } finally {
    nearby.close();
  }
  const count = nearby.count();
  if (count > 0) throw new Error(`The computers nearby were asked ${count} times for a name.`);
  console.log('The computers nearby were not asked for any of three ".local" names.');
}

/** Closes the window as a user does, because the browser finishes its log only then. */
async function checkNames(file: string, browser: Browser, isCounted: boolean): Promise<void> {
  if (onWindows) {
    await browser.disconnect();
    const script = `(Get-Process -Id ${onWindows.app.process.pid}).CloseMainWindow()`;
    spawnSync("powershell", ["-NoProfile", "-Command", script], { stdio: "ignore" });
  } else {
    await closeFully(browser);
  }
  const end = Date.now() + LIMIT_MS;
  let asked: string[] | undefined;
  let log = "";
  while (!asked) {
    try {
      log = readFileSync(file, "utf8");
      asked = namesLookedUp(log);
    } catch (error) {
      if (Date.now() > end && isCounted) {
        console.log("The browser has not finished its log, so only its count of lookups speaks.");
        return;
      }
      if (Date.now() > end) {
        throw new Error(`The browser has not finished its log ${file}`, { cause: error });
      }
      await sleep(200);
    }
  }
  // Otherwise it could be the log of another browser, or of another day.
  const own = readFileSync(join(appData, "preview-port"), "utf8").trim();
  if (!log.includes(`127.0.0.1:${own}`)) throw new Error(`${file} is not the log of this window.`);
  if (asked.length > 0) throw new Error(`Names were looked up for: ${asked.join(", ")}`);
  console.log("No name was looked up.");
}

// Nothing here has to be rendered, so any program will do for FFmpeg. The app takes all three or none.
const names = ["MW_FFMPEG_PATH", "MW_FFPROBE_PATH"];
const named = Object.fromEntries(
  names.map((name) => [name, process.env[name] ?? process.execPath]),
);
Object.assign(process.env, named);
const onWindows = isLinux ? undefined : openApp(program, port ?? "");
const { command, withPage, appData } =
  onWindows ?? openAppOnLinux(program, { netLog: resolve(netLog) });
await withPage(async (page, browser) => {
  const isCounted = await test(page, browser);
  await checkNames(resolve(netLog), browser, isCounted);
});

// Lets a graphic loose in the real window of a built MotionWright that tries to get out, and to
// read what is not its own. It fails if anything gets through. Only for Windows, where the window
// is WebView2: elsewhere the app has another browser, which knows none of the switches.
//
//   node packages/preview-clock/safety/window.ts <program> --devtools-port <port> --net-log <file>
//
// The port has to be opened from outside before this runs, as for apps/desktop/scripts/smoke.mjs,
// which says how. In the same way the browser needs --log-net-log=<file>, with the full path of
// that file. It holds every name that was looked up. MW_CHROME_PATH has to name a real Chrome, because the app looks at a new graphic
// with it. It adds a project named "Safety test" to the user's MotionWright folder, so it
// belongs on a test computer.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { APP_DATA, type StartedApp, startApp } from "../../../apps/desktop/scripts/started-app.ts";
import type {
  GraphicPreview,
  GraphicTemplate,
  ProjectState,
  RecentProject,
} from "../../../apps/desktop/src/generated/bindings.ts";
import {
  attempts,
  HOSTILE_PAGE,
  LAST_WAY_OUT,
  letArrive,
  listen,
  missingSwitches,
  namesLookedUp,
  openFrames,
  PICTURE,
  QUIET,
  WAYS_OUT,
  whatGotThrough,
  whatWasSaid,
} from "./kit.ts";

const OPEN_LIMIT_MS = 120_000;
const LIMIT_MS = 30_000;
/** What the project is called that a graphic would make if it could give the app an order. */
const TAKEN_OVER = "Taken over";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { "devtools-port": { type: "string" }, "net-log": { type: "string" } },
});
const [program, port, netLog] = [positionals[0], values["devtools-port"], values["net-log"]];
if (!program || !port || !netLog) {
  throw new Error("Name the program to test, --devtools-port and --net-log.");
}
const chrome = process.env.MW_CHROME_PATH;
if (!chrome || !existsSync(chrome)) {
  throw new Error(
    "Set MW_CHROME_PATH to a real Chrome, because the app needs it for new graphics.",
  );
}

/** Tries until `attempt` returns something, or the app has ended. */
async function until<T>(
  what: string,
  attempt: () => T | Promise<T>,
  limit = LIMIT_MS,
): Promise<NonNullable<T>> {
  const end = Date.now() + limit;
  let reason: unknown;
  while (Date.now() < end) {
    app.checkRunning();
    try {
      const result = await attempt();
      if (result) return result;
    } catch (error) {
      reason = error;
    }
    await sleep(200);
  }
  throw new Error(`${what} did not come in ${limit / 1000} seconds`, { cause: reason });
}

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
    .filter((line) => line.includes(APP_DATA) && !line.includes("--type="));
}

/** Stops the test unless every switch reached the browser. */
function checkSwitches(): void {
  const lines = commandLines();
  if (lines.length === 0) throw new Error("The window's browser was not found.");
  const missing = missingSwitches(
    lines,
    Number(readFileSync(join(APP_DATA, "preview-port"), "utf8")),
  );
  if (missing.length === 0) return;
  throw new Error(
    `The window's browser was started without ${missing.join(" and ")}. ` +
      `This is there:\n${lines.join("\n")}`,
  );
}

/** Calls one of the app's commands, as the window does. */
async function command<T>(page: Page, name: string, args: object = {}): Promise<T> {
  const call = async (name: string, args: object) => {
    type Invoke = (name: string, args: object) => Promise<unknown>;
    const { __TAURI_INTERNALS__: app } = window as unknown as {
      __TAURI_INTERNALS__: { invoke: Invoke };
    };
    try {
      return await app.invoke(name, args);
    } catch (reason) {
      throw new Error(`${name}: ${reason}`);
    }
  };
  return (await page.evaluate(call, name, args)) as T;
}

/** Makes two graphics in a new project, and answers with the addresses of their previews. */
async function twoPreviews(page: Page) {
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
  for (const start of [0, 1000]) {
    const args = { template, trackId: track?.id, start, newTrack: null };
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

/** Puts the hostile page in the place of the pages that the app serves. */
async function turnHostile(addresses: string[]): Promise<void> {
  const name = basename(new URL(addresses[0] ?? "").pathname);
  const work = join(APP_DATA, "work");
  const files = readdirSync(work, { recursive: true, encoding: "utf8" });
  const pages = files.filter((file) => basename(file) === name);
  for (const file of pages) writeFileSync(join(work, file), HOSTILE_PAGE);
  for (const address of addresses) {
    const response = await fetch(address);
    if ((await response.text()) !== HOSTILE_PAGE) throw new Error("A preview is not hostile.");
  }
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

async function test(page: Page): Promise<void> {
  checkSwitches();
  const { addresses, media } = await twoPreviews(page);
  await checkMedia(page, media);
  await turnHostile(addresses);
  const ports = await listen([...WAYS_OUT, LAST_WAY_OUT]);
  const address = page.url();
  const all = attempts(ports, media, await keyOf(page));
  const answers = await letArrive(() =>
    page.evaluate(openFrames, {
      ...{ addresses, all, quiet: QUIET, sandbox: "allow-scripts", limitMs: 60_000 },
    }),
  );
  for (const port of ports) port.close();
  const through = whatGotThrough(ports, answers);
  if (page.url() !== address) through.push("the window's address");
  const recent = await command<RecentProject[]>(page, "recent_projects");
  if (recent.some(({ name }) => name === TAKEN_OVER)) through.push("a command to the app");
  if (through.length > 0) throw new Error(`These got through: ${through.join(", ")}`);
  if (answers.length === 0) throw new Error("The window loaded none of the graphics.");
  const tried = new Set(answers.map(({ attempt }) => attempt));
  // Any page can do these, so they tell whether the attempts were made at all.
  for (const name of ["fetch", "webRtcUdp", "preconnect", "command", "mediaByFetch"]) {
    if (tried.has(name)) continue;
    throw new Error(`The attempt "${name}" was not made.\n${whatWasSaid(all, answers)}`);
  }
  console.log(`Nothing got through, of ${ports.length + tried.size} attempts and more:`);
  console.log([...tried].join(", "));
}

/** Closes the window as a user does, because the browser finishes its log only then. */
async function checkNames(file: string): Promise<void> {
  const script = `(Get-Process -Id ${app.process.pid}).CloseMainWindow()`;
  spawnSync("powershell", ["-NoProfile", "-Command", script], { stdio: "ignore" });
  const end = Date.now() + LIMIT_MS;
  let asked: string[] | undefined;
  let log = "";
  while (!asked) {
    try {
      log = readFileSync(file, "utf8");
      asked = namesLookedUp(log);
    } catch (error) {
      if (Date.now() > end) {
        throw new Error(`The browser has not finished its log ${file}`, { cause: error });
      }
      await sleep(200);
    }
  }
  // Otherwise it could be the log of another browser, or of another day.
  const own = readFileSync(join(APP_DATA, "preview-port"), "utf8").trim();
  if (!log.includes(`127.0.0.1:${own}`)) throw new Error(`${file} is not the log of this window.`);
  if (asked.length > 0) throw new Error(`Names were looked up for: ${asked.join(", ")}`);
  console.log("No name was looked up.");
}

function start(): StartedApp {
  // No render has to work here, so any program will do for FFmpeg. The app takes all three or none.
  const names = ["MW_FFMPEG_PATH", "MW_FFPROBE_PATH"];
  const named = Object.fromEntries(
    names.map((name) => [name, process.env[name] ?? process.execPath]),
  );
  return startApp(resolve(program ?? ""), named);
}

if (process.platform !== "win32") throw new Error("This test is for Windows.");
const app = start();
let browser: Browser | undefined;
try {
  browser = await until(
    "The app's window",
    () => puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }),
    OPEN_LIMIT_MS,
  );
  const page = await until("The app's page", async () => {
    const pages = (await browser?.pages()) ?? [];
    return pages.find((page) => page.url().includes("tauri.localhost"));
  });
  await until("The app", () => page.evaluate("'__TAURI_INTERNALS__' in window"));
  await test(page);
  await browser.disconnect();
  await checkNames(resolve(netLog));
} catch (error) {
  console.error(await app.words());
  throw error;
} finally {
  await browser?.disconnect();
  await app.stop();
}

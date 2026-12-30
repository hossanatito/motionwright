// Fills src-tauri/resources/runtime with what the app runs beside itself: the Node helper, its
// engine plugins, their fonts and Node. Tauri runs this before it builds or starts the app.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// Node for Windows.
const WINDOWS_NODE = {
  name: "node.exe",
  url: "https://nodejs.org/dist/v22.24.0/win-x64/node.exe",
  sha256: "f691be7921d1e32d13307f3ed4ef16958d2ea36b69586c5a51043cbd220ca825",
};
// The licence that has to come with it. The app's notices contain it too, on every system.
const NODE_LICENCE = {
  name: "node-LICENSE.txt",
  url: "https://raw.githubusercontent.com/nodejs/node/v22.24.0/LICENSE",
  sha256: "c738ae413cf561f174e34f6961f8ca458aae2369a73640dda6234c629b98bcc4",
};

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const runtime = path("../src-tauri/resources/runtime/");
const helperPackage = path("../../../packages/helper/");
const hyperframesPackage = path("../../../packages/engine-hyperframes/");

// Tauri names the system it is building for. Run by hand, this prepares for the current one.
const target = process.env.TAURI_ENV_PLATFORM ?? process.platform;
const ATTEMPTS = 5;
const forWindows = target === "windows" || target === "win32";

// Without these, the app would draw every graphic in the computer's own fonts, and not say so.
const fonts = join(hyperframesPackage, "fonts");
const fontList = join(fonts, "fonts.css");
if (!existsSync(fontList)) {
  throw new Error(`The fonts for the graphics are missing: there is no ${fontList}`);
}

await mkdir(runtime, { recursive: true });
execFileSync(process.execPath, ["build.mjs"], { cwd: helperPackage, stdio: "inherit" });
await copyFile(`${helperPackage}dist/helper.mjs`, `${runtime}helper.mjs`);
// Where Node looks for a package that helper.mjs imports.
const hyperframes = `${runtime}node_modules/@motionwright/engine-hyperframes`;
execFileSync(
  process.execPath,
  ["--disable-warning=ExperimentalWarning", "build.mjs", hyperframes],
  {
    cwd: hyperframesPackage,
    stdio: "inherit",
  },
);
// The list of what is in the plugin is for the app's notices (notices.mjs), which read it here.
// Nothing reads it when the app runs, so it is not installed.
const notices = path("../node_modules/.notices/");
await mkdir(notices, { recursive: true });
await rename(`${hyperframes}/licences.json`, `${notices}engine-licences.json`);
// Emptied first, so that a font that is no longer shipped does not stay.
await rm(`${runtime}fonts`, { recursive: true, force: true });
await cp(fonts, `${runtime}fonts`, { recursive: true });
await Promise.all([
  download(NODE_LICENCE),
  forWindows ? download(WINDOWS_NODE) : copyRunningNode(`${runtime}node`),
]);

async function download({ name, url, sha256: expected }) {
  const destination = `${runtime}${name}`;
  const existing = await readFile(destination).catch(() => undefined);
  if (existing && sha256(existing) === expected) return;

  console.log(`Downloading ${url}`);
  const file = await fetchFile(url);
  const found = sha256(file);
  if (found !== expected) {
    throw new Error(`${url} is not the expected file: its SHA-256 is ${found}`);
  }
  await writeFile(destination, file);
}

/** Fetches a file, trying again when the server or the connection fails for a moment. */
async function fetchFile(url) {
  for (let attempt = 1; ; attempt++) {
    let problem;
    try {
      const response = await fetch(url);
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      problem = new Error(`${url} answered ${response.status}`);
      if (response.status < 500 && response.status !== 429) attempt = ATTEMPTS;
    } catch (error) {
      problem = error;
    }
    if (attempt >= ATTEMPTS) throw problem;
    console.log(`${problem.message}. Trying again.`);
    await sleep(attempt * 3000);
  }
}

async function copyRunningNode(destination) {
  // Moved into place, because a file that is running cannot be written over.
  const fresh = `${destination}.new`;
  await copyFile(process.execPath, fresh);
  await chmod(fresh, 0o755);
  await rename(fresh, destination);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

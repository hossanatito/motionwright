// Fills src-tauri/resources/runtime with what the app runs beside itself: the Node helper and
// Node. Tauri runs this before it builds or starts the app.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const NODE_URL = "https://nodejs.org/dist/v22.24.0/win-x64/node.exe";
const NODE_SHA256 = "f691be7921d1e32d13307f3ed4ef16958d2ea36b69586c5a51043cbd220ca825";

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const runtime = path("../src-tauri/resources/runtime/");
const helperPackage = path("../../../packages/helper/");

// Tauri names the system it is building for. Run by hand, this prepares for the current one.
const target = process.env.TAURI_ENV_PLATFORM ?? process.platform;
const forWindows = target === "windows" || target === "win32";

await mkdir(runtime, { recursive: true });
execFileSync(process.execPath, ["build.mjs"], { cwd: helperPackage, stdio: "inherit" });
await copyFile(`${helperPackage}dist/helper.mjs`, `${runtime}helper.mjs`);
if (forWindows) await downloadNode(`${runtime}node.exe`);
else await copyRunningNode(`${runtime}node`);

async function downloadNode(destination) {
  const existing = await readFile(destination).catch(() => undefined);
  if (existing && sha256(existing) === NODE_SHA256) return;

  console.log(`Downloading ${NODE_URL}`);
  const response = await fetch(NODE_URL);
  if (!response.ok) throw new Error(`${NODE_URL} answered ${response.status}`);
  const node = Buffer.from(await response.arrayBuffer());
  const found = sha256(node);
  if (found !== NODE_SHA256) {
    throw new Error(`The downloaded Node is not the expected file: its SHA-256 is ${found}`);
  }
  await writeFile(destination, node);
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

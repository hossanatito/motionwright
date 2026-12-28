// Small helpers shared by the tools: finding programs, running them, reading options.

import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Masters and prepared copies, kept out of the app. Not committed. */
export const DEFAULT_WORK = path.join(ROOT, ".work");
export const FONT_FOLDER = path.join(ROOT, "node_modules", "@fontsource", "inter", "files");

const WINDOWS = process.platform === "win32";

/** Reads `--seconds`, `--out` and `--work`. */
export function readOptions() {
  const { values } = parseArgs({
    options: { seconds: { type: "string", default: "60" }, out: { type: "string" }, work: { type: "string" } },
  });
  const seconds = Number(values.seconds);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 136) {
    throw new Error("--seconds must be a whole number from 1 to 136, the most a 12-bit frame number can count");
  }
  return {
    seconds,
    out: path.resolve(values.out ?? path.join(ROOT, "app", "public", "material")),
    work: path.resolve(values.work ?? DEFAULT_WORK),
  };
}

function findOnPath(name) {
  const names = WINDOWS ? [`${name}.exe`] : [name];
  for (const folder of (process.env.PATH ?? "").split(path.delimiter)) {
    for (const candidate of names) {
      const full = path.join(folder, candidate);
      try {
        accessSync(full, constants.X_OK);
        return full;
      } catch {
        // Not in this folder.
      }
    }
  }
  return null;
}

function programFromSetting(setting) {
  const value = process.env[setting];
  if (!value) return null;
  if (!existsSync(value)) throw new Error(`${setting} points at ${value}, which does not exist`);
  return path.resolve(value);
}

export function ffmpegPath() {
  const found = programFromSetting("MW_FFMPEG_PATH") ?? findOnPath("ffmpeg");
  if (!found) throw new Error("FFmpeg was not found. Install it, or set MW_FFMPEG_PATH");
  return found;
}

/** MW_FFPROBE_PATH, else the ffprobe beside FFmpeg, else the one on PATH. */
export function ffprobePath() {
  const beside = path.join(path.dirname(ffmpegPath()), WINDOWS ? "ffprobe.exe" : "ffprobe");
  const found = programFromSetting("MW_FFPROBE_PATH") ?? (existsSync(beside) ? beside : findOnPath("ffprobe"));
  if (!found) throw new Error("ffprobe was not found. Install it, or set MW_FFPROBE_PATH");
  return found;
}

export function chromePath() {
  const fromSetting = programFromSetting("MW_CHROME_PATH");
  if (fromSetting) return fromSetting;
  const usual = WINDOWS
    ? [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]
        .filter(Boolean)
        .map((folder) => path.join(folder, "Google", "Chrome", "Application", "chrome.exe"))
    : ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
  const found =
    usual.find((candidate) => existsSync(candidate)) ??
    ["google-chrome", "google-chrome-stable", "chromium", "chrome"].map(findOnPath).find(Boolean);
  if (!found) throw new Error("Chrome was not found. Install it, or set MW_CHROME_PATH");
  return found;
}

/** Runs a program and gives back what it wrote to standard output, as bytes. */
export function run(command, args, { cwd, env, show = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", show ? "inherit" : "pipe", show ? "inherit" : "pipe"],
      windowsHide: true,
    });
    const output = [];
    let errors = "";
    child.stdout?.on("data", (chunk) => output.push(chunk));
    child.stderr?.on("data", (chunk) => {
      errors = (errors + chunk).slice(-4000);
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) resolve(Buffer.concat(output));
      else reject(new Error(`${path.basename(command)} stopped with ${signal ?? `code ${code}`}\n${errors}`));
    });
  });
}

export function ffmpeg(args, options) {
  return run(ffmpegPath(), ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args], options);
}

export async function ffprobe(args) {
  const output = await run(ffprobePath(), ["-v", "error", "-of", "json", ...args]);
  return JSON.parse(output.toString("utf8"));
}

/** Marks H.264 or VP9 as ordinary HD colour, so every player shows the same colours. */
export const BT709_TAGS = ["-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"];
/** The same marks on the pictures themselves. FFmpeg 8 takes them from there and ignores the settings above. */
export const BT709_FILTER = "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709";

/** True when the file was started with `node file.mjs`, not imported. Real paths, as either may go through a link. */
export function isMain(moduleUrl) {
  return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(moduleUrl));
}

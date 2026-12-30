// Closing the app's window as a person does, and what the app leaves running after that.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Hand } from "./hand.ts";

const isLinux = process.platform === "linux";

function run(program: string, args: string[]): string {
  const { status, signal, error, stdout } = spawnSync(program, args, {
    ...{ encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 60_000 },
  });
  if (status !== 0) {
    const how = error?.message ?? `${program} ended with ${signal ?? status}`;
    throw new Error(`${args.join(" ")}: ${how}`);
  }
  return stdout.trim();
}

const script = (name: string) => fileURLToPath(new URL(`../../scripts/${name}`, import.meta.url));

const runScript = (name: string, ...args: string[]) =>
  run("pwsh", ["-NoProfile", "-File", script(`windows/${name}`), ...args]);

/** Presses the X of the app's window, or does what comes of it. The app may refuse. */
export function pressTheX(app: number): void {
  if (!isLinux) {
    console.log(runScript("close-window.ps1", String(app)));
    return;
  }
  const only = ["--all", "--onlyvisible", "--pid", String(app), "--name", "^MotionWright$"];
  const window = run("xdotool", ["search", ...only]);
  if (!/^\d+$/.test(window)) throw new Error(`These windows are the app's: "${window}"`);
  run("python3", [script("linux/close-window.py"), window]);
}

/** Whether a program runs on Linux. One that has ended can still have its number for a while. */
export function isRunning(id: number): boolean {
  if (!existsSync(`/proc/${id}/stat`)) return false;
  // The state comes after the name, which can have anything in it.
  return !/\) [ZX] [^)]*$/.test(readFileSync(`/proc/${id}/stat`, "utf8"));
}

/**
 * The FFmpeg, the Chrome and the helper that this app runs. On Windows they lie in its own folders.
 * On Linux they are the computer's, and what the app has started has the user's folder of the test.
 */
export function programsOf(app: { program: string; appData: string; home: string }): string[] {
  const all = isLinux
    ? programsWithHome(app.home)
    : runScript("programs-in.ps1", join(app.appData, "tools"), dirname(resolve(app.program)))
        .split(/\r?\n/)
        .filter(Boolean);
  return all.filter((one) => /ffmpeg|ffprobe|chrome|headless_shell|node/i.test(basename(one)));
}

function programsWithHome(home: string): string[] {
  return readdirSync("/proc").flatMap((id) => {
    if (!/^\d+$/.test(id)) return [];
    try {
      const isOurs = readFileSync(`/proc/${id}/environ`, "utf8").includes(`HOME=${home}\0`);
      return isOurs ? [`${id} ${readlinkSync(`/proc/${id}/exe`)}`] : [];
    } catch {
      // It has ended, or it is another user's.
      return [];
    }
  });
}

/** The longest time after which the app closes without an answer, by its own source. */
export function longestLimit(): number {
  const source = new URL("../../src-tauri/src/commands/quit.rs", import.meta.url);
  const limits = readFileSync(source, "utf8").matchAll(/^const .*: Duration = (.*);/gm);
  const seconds = [...limits].map(([, value = ""]) => {
    const [, number] = /^Duration::from_secs\((\d+)\)$/.exec(value) ?? [];
    return Number(number);
  });
  const longest = Math.max(...seconds);
  if (!(longest > 0)) throw new Error("The time limits in quit.rs could not be read.");
  return longest * 1000;
}

/** The question that comes in the way. No other dialog of the app has to be read at once. */
const QUESTION = "dialog:has([role=alert])";

/** Counts from now on how often the window hears that the app stays open for a reason. */
export async function countRefusals({ page }: Hand): Promise<() => Promise<number>> {
  await page.evaluate(async () => {
    type Tauri = {
      invoke(name: string, args: object): Promise<unknown>;
      transformCallback(callback: () => void): number;
    };
    const globals = window as unknown as { __TAURI_INTERNALS__: Tauri; refusals: number };
    globals.refusals = 0;
    const tauri = globals.__TAURI_INTERNALS__;
    const handler = tauri.transformCallback(() => {
      globals.refusals += 1;
    });
    const target = { kind: "Any" };
    await tauri.invoke("plugin:event|listen", { event: "quit-blocked", target, handler });
  });
  return () => page.evaluate(() => (window as unknown as { refusals: number }).refusals);
}

/** Fails unless there is one question, and it is about the export. */
export async function checkQuestion(hand: Hand) {
  const titles = await hand.names("dialog[open] h2");
  const asked = titles.filter((title) => title !== "Exporting the video");
  const text = await hand.text(QUESTION);
  const isRight =
    asked.join() === "The video is still being exported" &&
    text.includes("If you close MotionWright now, the export stops, and there will be no video.");
  if (!isRight) {
    throw new Error(`The window should ask about the export. It has "${titles.join('", "')}"`);
  }
}

export const answerQuestion = (hand: Hand, choice: RegExp) =>
  hand.click(`${QUESTION} button`, choice);

/** The share of the export that is done, from 0 to 1. */
export const shareDone = ({ page }: Hand) =>
  page.$eval("dialog progress", (bar) => (bar as HTMLProgressElement).value);

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** The folder where MotionWright keeps its own files on Windows. */
export const APP_DATA = join(process.env.LOCALAPPDATA ?? "", "org.motionwright.desktop");
const LOG = join(APP_DATA, "logs", "MotionWright.log");
/** How many lines of what the app wrote are shown. The last ones say why it ended. */
const LINES = 60;
const END_LIMIT_MS = 30_000;

export interface StartedApp {
  process: ChildProcess;
  /** What it has written so far: its error output, or else what it added to its log. */
  words(): Promise<string>;
  hasEnded(): boolean;
  /** Throws if the app has ended or never began. */
  checkRunning(): void;
  /**
   * Ends it, and the programs that it started, and waits until it is gone. Another copy started
   * before that would find this one, and leave.
   */
  stop(): Promise<void>;
}

/** Starts a built MotionWright and keeps what it writes, for when a check fails. */
export function startApp(program: string, env: NodeJS.ProcessEnv = {}): StartedApp {
  const logBefore = readLog();
  const app = spawn(program, [], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, ...env },
  });
  let output = "";
  let startError: Error | undefined;
  app.stderr.setEncoding("utf8").on("data", (text) => {
    output += text;
  });
  app.on("error", (error) => {
    startError = error;
  });
  const hasEnded = () => app.exitCode !== null || app.signalCode !== null;
  const words = async () => {
    // The last words can come after the end.
    if (hasEnded()) await sleep(500);
    const log = readLog();
    const added = log.startsWith(logBefore) ? log.slice(logBefore.length) : log;
    const [from, text] = output.trim() ? ["error output", output] : ["log", added];
    const last = text.trim().split("\n").slice(-LINES).join("\n");
    return last ? `The end of the app's ${from}:\n${last}` : "The app wrote nothing.";
  };
  return {
    process: app,
    words,
    hasEnded,
    checkRunning() {
      if (startError) throw new Error(`The app could not be started: ${startError.message}`);
      if (hasEnded())
        throw new Error(`The app stopped with code ${app.exitCode ?? app.signalCode}`);
    },
    async stop() {
      if (startError || hasEnded()) return;
      if (process.platform === "win32") {
        // WebView2 and the helper are separate programs that the app started.
        spawnSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
      } else {
        app.kill();
      }
      const end = Date.now() + END_LIMIT_MS;
      while (!hasEnded()) {
        if (Date.now() > end) throw new Error("The app did not end when it was stopped.");
        await sleep(50);
      }
    },
  };
}

function readLog(): string {
  try {
    return readFileSync(LOG, "utf8");
  } catch {
    return "";
  }
}

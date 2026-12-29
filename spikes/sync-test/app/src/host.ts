// The few things the page needs from the program around it. The automated check
// in e2e/run.mjs supplies its own, as `window.syncTestHost`.

import { invoke } from "@tauri-apps/api/core";

import type { PlayerEvent } from "./players.ts";
import type { Machine } from "./report.ts";

/** How the program answered the browser's requests for one file. */
export interface FileAnswer {
  file: string;
  count: number;
  /** From the request until the answer was handed over, at worst, in ms. */
  slowestMs: number;
  /** From the request until the program's window had time for the next thing: more means that the window was busy. */
  slowestWindowMs: number;
}

/** How long the thread of the program's window made a small task wait, at worst. It was asked ten times a second. */
export interface ThreadWait {
  longestMs: number;
  /** When that task was handed in, in ms since 1970, as `Date.now()` counts. */
  at: number;
  /** How many were handed in. */
  count: number;
}

export interface Host {
  /** Run without a click, save the report and quit. */
  auto: boolean;
  /** Where the graphics' own pages and the films, pictures and sound are served, ending in "/". */
  graphicAddress: string;
  materialAddress: string;
  /** The graphics chip is left out: the page asks WebGL. */
  machineInfo(): Promise<Omit<Machine, "gpu">>;
  /** A PNG of the whole window. */
  capture(): Promise<ArrayBuffer>;
  /** The answers since the last time this was asked. */
  fileAnswers(): Promise<FileAnswer[]>;
  /** Starts to watch the window's thread anew. */
  watchWindowThread(): Promise<void>;
  /** Stops, and gives the longest wait. Null when it was not being watched. */
  windowThreadWait(): Promise<ThreadWait | null>;
  /** Returns where the report was written. */
  saveReport(json: string): Promise<string>;
  finish(code: number): Promise<void>;

  // The rest is for finding the cause of a freeze.

  /** "software" in the second window, whose browser was started to decode video in software. */
  role: "main" | "software";
  /** Set when the program was started to find the cause by itself. */
  autoCause: CauseSize | null;
  /** Starts to listen anew to what this window's browser says of its players. Only those made from now on are told of in full. */
  watchPlayers(): Promise<void>;
  playerEvents(): Promise<PlayerEvent[]>;
  /** Whether this window's browser process was started with the argument for software decoding. Null when that cannot be seen. */
  softwareArgument(): Promise<boolean | null>;
  /** From the main window: shows the second one in its place, has it do a task, and gives its answer. */
  inSoftwareWindow(task: string): Promise<string>;
  /** In the second window: waits for a task, and answers it. */
  nextTask(): Promise<string>;
  taskDone(answer: string): Promise<void>;
  /** Keeps the computer awake and its screen on, or no longer. */
  keepAwake(on: boolean): Promise<void>;
  /** Replaces what was saved before of the same session, which is known by when it began. Returns where it is. */
  saveCause(session: string, text: string): Promise<string>;
}

export interface CauseSize {
  rounds: number;
  /** Of each run. */
  seconds: number;
}

declare global {
  /** The commit the app was built from, or "local". Filled in by vite.config.ts. */
  const __BUILD__: string;
  interface Window {
    syncTestHost?: Host;
    /** Set by the program when it was started with `--auto`. */
    syncTestAuto?: boolean;
    syncTestAutoCause?: CauseSize | null;
    /** Set by the program in its second window. */
    syncTestSoftware?: boolean;
  }
}

// On Windows a scheme of the app's own has an ordinary http address.
const addressOf = (scheme: string) =>
  navigator.userAgent.includes("Windows") ? `http://${scheme}.localhost/` : `${scheme}://localhost/`;

const app: Host = {
  auto: window.syncTestAuto === true,
  graphicAddress: addressOf("graphic"),
  materialAddress: addressOf("material"),
  machineInfo: () => invoke("machine_info"),
  capture: () => invoke("capture"),
  fileAnswers: () => invoke("file_answers"),
  watchWindowThread: () => invoke("watch_window_thread"),
  windowThreadWait: () => invoke("window_thread_wait"),
  saveReport: (json) => invoke("save_report", { json }),
  finish: (code) => invoke("finish", { code }),
  role: window.syncTestSoftware ? "software" : "main",
  autoCause: window.syncTestAutoCause ?? null,
  watchPlayers: () => invoke("watch_players"),
  playerEvents: () => invoke("player_events"),
  softwareArgument: () => invoke("software_argument"),
  inSoftwareWindow: (task) => invoke("in_software_window", { task }),
  nextTask: () => invoke("next_task"),
  taskDone: (answer) => invoke("task_done", { answer }),
  keepAwake: (on) => invoke("keep_awake", { on }),
  saveCause: (session, text) => invoke("save_cause", { session, text }),
};

export const host: Host = window.syncTestHost ?? app;

// The few things the page needs from the program around it. The automated check
// in e2e/run.mjs supplies its own, as `window.syncTestHost`.

import { invoke } from "@tauri-apps/api/core";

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
}

declare global {
  /** The commit the app was built from, or "local". Filled in by vite.config.ts. */
  const __BUILD__: string;
  interface Window {
    syncTestHost?: Host;
    /** Set by the program when it was started with `--auto`. */
    syncTestAuto?: boolean;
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
};

export const host: Host = window.syncTestHost ?? app;

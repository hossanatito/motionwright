// The few things the page needs from the program around it. The automated check
// in e2e/run.mjs supplies its own, as `window.syncTestHost`.

import { invoke } from "@tauri-apps/api/core";

import type { Machine } from "./report.ts";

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
  saveReport: (json) => invoke("save_report", { json }),
  finish: (code) => invoke("finish", { code }),
};

export const host: Host = window.syncTestHost ?? app;

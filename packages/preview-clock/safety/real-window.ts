// Starts a built MotionWright on Windows and reaches its window through WebView2's debugging port.
// The port has to be opened from outside, as apps/desktop/scripts/smoke.mjs says.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { APP_DATA, startApp } from "../../../apps/desktop/scripts/started-app.ts";

export type { Page };

/** The first start on a new machine is slow. */
const OPEN_LIMIT_MS = 120_000;
export const LIMIT_MS = 30_000;

const WHY: Record<string, string> = {
  MW_CHROME_PATH: "a real Chrome, because the app needs it for new graphics",
  MW_FFMPEG_PATH: "a real FFmpeg, because the app renders with it",
  MW_FFPROBE_PATH: "a real FFprobe, because the app takes it only together with FFmpeg",
};

/** Stops at once if one of these variables does not name a program. */
export function needPrograms(...names: string[]): void {
  for (const name of names) {
    if (!existsSync(process.env[name] ?? "")) throw new Error(`Set ${name} to ${WHY[name]}.`);
  }
}

/** Tries until `attempt` returns something, or `check` throws. */
export async function until<T>(
  what: string,
  attempt: () => T | Promise<T>,
  limit = LIMIT_MS,
  check = () => {},
): Promise<NonNullable<T>> {
  const end = Date.now() + limit;
  let reason: unknown;
  while (Date.now() < end) {
    check();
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

export function openApp(program: string, port: string) {
  if (process.platform !== "win32") throw new Error("This test is for Windows.");
  const app = startApp(resolve(program));

  /** Fails at once when the app has ended. */
  const whileItRuns = <T>(what: string, attempt: () => T | Promise<T>, limit?: number) =>
    until(what, attempt, limit, app.checkRunning);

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

  /** Waits for the window, does this with its page, and ends the app. */
  async function withPage(work: (page: Page, browser: Browser) => Promise<void>): Promise<void> {
    let browser: Browser | undefined;
    try {
      browser = await whileItRuns(
        "The app's window",
        () => puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }),
        OPEN_LIMIT_MS,
      );
      const page = await whileItRuns("The app's page", async () => {
        const pages = (await browser?.pages()) ?? [];
        return pages.find((page) => page.url().includes("tauri.localhost"));
      });
      await whileItRuns("The app", () => page.evaluate("'__TAURI_INTERNALS__' in window"));
      await work(page, browser);
    } catch (error) {
      console.error(await app.words());
      throw error;
    } finally {
      await browser?.disconnect();
      await app.stop();
    }
  }

  return { app, appData: APP_DATA, command, withPage };
}

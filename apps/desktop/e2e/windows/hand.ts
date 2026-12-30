// The hand and the eyes of a person at the app's window: clicks, keys and what can be read there.
// Everything is found by what it is and by its name, as a screen reader says it.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  LIMIT_MS,
  type Page,
  until as untilInTime,
} from "../../../../packages/preview-clock/safety/real-window.ts";
import type { Rect } from "./pictures.ts";

/** Runs in the page: the names of these things. */
function namesOf(all: (Element | null)[]): string[] {
  return all.map((one) => {
    const label = (one as HTMLInputElement | null)?.labels?.[0];
    const words = (label ?? one) as HTMLElement | null;
    // biome-ignore lint/performance/useDomNodeTextContent: what is hidden is no part of the name
    return (one?.ariaLabel ?? words?.innerText ?? "").trim();
  });
}

export class Hand {
  readonly page: Page;
  /** Fails when the app has ended. */
  readonly #check: () => void;

  constructor(page: Page, check: () => void = () => {}) {
    this.page = page;
    this.#check = check;
  }

  until<T>(what: string, attempt: () => T | Promise<T>, limit = LIMIT_MS) {
    return untilInTime(what, attempt, limit, this.#check);
  }

  /** The names of everything of a kind, which is a CSS selector. */
  names(kind: string): Promise<string[]> {
    return this.page.$$eval(kind, namesOf);
  }

  /** The name of what has the focus. */
  async focused(): Promise<string> {
    const [name = ""] = await this.page.$$eval(":focus", namesOf);
    return name;
  }

  /** What the window says, as text. */
  text(kind = "body"): Promise<string> {
    return this.page.evaluate(
      // biome-ignore lint/performance/useDomNodeTextContent: only what can be seen
      (kind) => (document.querySelector(kind) as HTMLElement | null)?.innerText ?? "",
      kind,
    );
  }

  async waitForText(words: string, limit?: number) {
    let seen = "";
    try {
      await this.until(
        `"${words}"`,
        async () => {
          seen = await this.text();
          return seen.includes(words);
        },
        limit,
      );
    } catch (error) {
      throw new Error(`The window does not say "${words}". It says:\n${seen}`, { cause: error });
    }
  }

  /** The first thing of a kind whose name fits. */
  async find(kind: string, name: RegExp, limit?: number) {
    let names: string[] = [];
    try {
      return await this.until(
        `${name}`,
        async () => {
          names = await this.names(kind);
          const at = names.findIndex((one) => name.test(one));
          return at < 0 ? undefined : (await this.page.$$(kind))[at];
        },
        limit,
      );
    } catch (error) {
      const there = names.map((one) => `"${one}"`).join(", ");
      throw new Error(`There is no ${name} among ${kind}, but ${there || "nothing"}`, {
        cause: error,
      });
    }
  }

  async click(kind: string, name: RegExp) {
    await (await this.find(kind, name)).click();
  }

  /** Presses keys one after the other. Those with a plus between them are held together. */
  async press(...presses: string[]) {
    type Key = Parameters<Page["keyboard"]["down"]>[0];
    for (const press of presses) {
      const keys = press.split("+") as Key[];
      for (const key of keys) await this.page.keyboard.down(key);
      for (const key of keys.toReversed()) await this.page.keyboard.up(key);
    }
  }

  /** Writes over what is in the field that has the focus. */
  async write(text: string) {
    await this.press("Control+a");
    await this.page.keyboard.type(text);
  }

  /** Drags from the middle of something, or from a place in it, by a distance. */
  async drag(from: { x: number; y: number }, to: { x: number; y: number }) {
    const { mouse } = this.page;
    await mouse.move(from.x, from.y);
    await mouse.down();
    await mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 5 });
    await mouse.move(to.x, to.y, { steps: 5 });
    await mouse.up();
  }

  async placeOf(kind: string, name: RegExp): Promise<Rect> {
    const box = await (await this.find(kind, name)).boundingBox();
    if (!box) throw new Error(`${name} is not to be seen.`);
    return box;
  }
}

/** Writes a file's full path in the system's own dialog, and presses its main button. */
export async function answerDialog(hand: Hand, title: string, file: string, app?: number) {
  if (process.platform === "win32") {
    const url = new URL("../../scripts/windows/answer-dialog.ps1", import.meta.url);
    const args = ["-NoProfile", "-File", fileURLToPath(url), String(app), title, file];
    const { status, signal, error, stdout } = spawnSync("pwsh", args, {
      ...{ encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 120_000 },
    });
    console.log(stdout?.trim());
    if (status !== 0) {
      const how = error?.message ?? `the script ended with ${signal ?? status}`;
      throw new Error(`The dialog "${title}" could not be answered: ${how}.`);
    }
    return;
  }
  // GTK's dialog, on a screen without a window manager, so it has to be given the keyboard. The path
  // is pasted, as keys get lost while the field for it opens. Needs xdotool and xclip.
  const run = (program: string, args: string[], input?: string) =>
    spawnSync(program, args, { encoding: "utf8", input }).stdout?.trim() ?? "";
  const xdotool = (...args: string[]) => run("xdotool", args);
  const find = () => xdotool("search", "--onlyvisible", "--name", `^${title}$`).split("\n")[0];
  const screen = () => {
    const args = [
      "-v",
      "error",
      "-f",
      "x11grab",
      "-i",
      process.env.DISPLAY ?? "",
      "-frames:v",
      "1",
    ];
    return run(process.env.MW_FFMPEG_PATH ?? "ffmpeg", [...args, "-f", "md5", "-"]);
  };
  /** Until the screen has another picture than before, and it stays. */
  let seen = "";
  const change = (what: string) => {
    const old = seen;
    return hand.until(what, () => {
      const before = seen;
      seen = screen();
      return seen !== old && seen === before;
    });
  };
  const dialog = await hand.until(`The dialog "${title}"`, find);
  xdotool("windowfocus", "--sync", dialog);
  await change("The dialog on the screen");
  xdotool("key", "ctrl+l");
  await change("The field for the name");
  spawnSync("xclip", ["-selection", "clipboard"], {
    ...{ input: file, stdio: ["pipe", "ignore", "ignore"] },
  });
  xdotool("key", "ctrl+a", "ctrl+v");
  await change("The name in its field");
  xdotool("key", "Return");
  await hand.until("The end of the dialog", () => !find());
  console.log(`In the dialog "${title}", gave ${file}`);
}

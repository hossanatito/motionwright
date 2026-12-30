// Adds an ordinary graphic in the real window of a built MotionWright, and finds out from pictures of
// the window whether it is seen: before it is rendered, after that, and while it plays.
//
//   node packages/preview-clock/safety/live.ts <program> --devtools-port <port>
//                                              [--screenshots <folder>]
//
// The port has to be opened from outside before this runs, as for apps/desktop/scripts/smoke.mjs,
// which says how. MW_CHROME_PATH, MW_FFMPEG_PATH and MW_FFPROBE_PATH have to name the real programs.
// It makes a project in the user's MotionWright folder, so it belongs on a test computer.
//
// On Linux it does the same with the app's real commands and with Chrome for the window, as
// linux-window.ts says. It needs no port there, and makes its project in a folder of its own:
//
//   pnpm --filter @motionwright/desktop prepare-runtime
//   pnpm --filter @motionwright/desktop build
//   cargo build -p motionwright-desktop --features tauri/custom-protocol
//   xvfb-run -a node packages/preview-clock/safety/live.ts target/debug/motionwright-desktop
//
// Without a built app, apps/desktop/e2e/live.spec.ts does it over a stand-in for the commands.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { KeyInput, Page } from "puppeteer-core";
import type {
  GraphicPreview,
  RecentProject,
} from "../../../apps/desktop/src/generated/bindings.ts";
import { openAppOnLinux } from "./linux-window.ts";
import { needPrograms, openApp } from "./real-window.ts";
import { type AppWindow, checkSeen } from "./seen.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { "devtools-port": { type: "string" }, screenshots: { type: "string" } },
});
const [program, port, folder] = [positionals[0], values["devtools-port"], values.screenshots];
const isLinux = process.platform === "linux";
if (!program || !(port || isLinux)) {
  throw new Error("Name the program to test, and --devtools-port.");
}
needPrograms("MW_CHROME_PATH", "MW_FFMPEG_PATH", "MW_FFPROBE_PATH");
if (folder) mkdirSync(folder, { recursive: true });

const { command, withPage } = isLinux ? openAppOnLinux(program) : openApp(program, port ?? "");

/** The project has only one. Its folder is named after its name, and its file has its id. */
async function graphicOf(page: Page): Promise<string> {
  const recent = await command<RecentProject[]>(page, "recent_projects");
  const [newest] = recent.sort((a, b) => b.openedAt - a.openedAt);
  const graphics = join(newest?.folder ?? "", "graphics");
  const files = readdirSync(graphics).map((name) => join(graphics, name, "graphic.json"));
  const [file, ...others] = files.filter((file) => existsSync(file));
  if (!file || others.length > 0) {
    throw new Error("The new project does not have just one graphic.");
  }
  return JSON.parse(readFileSync(file, "utf8")).id;
}

async function reach(page: Page): Promise<AppWindow> {
  const session = await page.createCDPSession();
  return {
    evaluate: (expression) => page.evaluate(expression),
    async press(keys) {
      const all = keys.split("+") as KeyInput[];
      for (const key of all) await page.keyboard.down(key);
      for (const key of all.reverse()) await page.keyboard.up(key);
    },
    async picture(part) {
      const clip = { ...part, scale: 1 };
      return (await session.send("Page.captureScreenshot", { clip })).data;
    },
    async isRendered() {
      // Asking again changes nothing. The answer is the one for the graphic as it is now.
      const graphicId = await graphicOf(page);
      const { renderedUrl } = await command<GraphicPreview>(page, "prepare_graphic", { graphicId });
      return renderedUrl !== null;
    },
    say: (line) => console.log(line),
    async keep(name, picture) {
      if (folder) writeFileSync(join(folder, `${name}.png`), Buffer.from(picture, "base64"));
    },
  };
}

await withPage(async (page) => {
  try {
    await checkSeen(await reach(page));
  } catch (error) {
    if (isLinux) throw error;
    // The desktop's picture tells a graphic that is not seen from one that only this picture lacks.
    const report = new URL("../../../apps/desktop/scripts/windows/report.ps1", import.meta.url);
    const picture = folder ? [join(folder, "desktop-without-the-graphic.png")] : [];
    const args = ["-NoProfile", "-File", fileURLToPath(report), ...picture];
    spawnSync("pwsh", args, { stdio: "inherit", timeout: 60_000 });
    throw error;
  }
});
console.log("A graphic is seen before it is rendered, after that, and while it plays.");

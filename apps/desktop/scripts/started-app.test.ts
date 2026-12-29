// @vitest-environment node
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { startApp } from "./started-app.ts";

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "mw-started-"));
});
afterEach(() => rm(folder, { recursive: true, force: true }));

// On Windows a program is ended without being asked, and it cannot be a script.
test.skipIf(process.platform === "win32")(
  "an app that is stopped is gone before anything else is started",
  async () => {
    const program = join(folder, "app");
    await writeFile(
      program,
      `#!${process.execPath}
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 700));
setInterval(() => {}, 1000);
console.error("ready");`,
    );
    await chmod(program, 0o755);
    const app = startApp(program);
    await vi.waitUntil(async () => (await app.words()).includes("ready"), 30_000);
    await app.stop();
    expect(app.hasEnded()).toBe(true);
    await app.stop();
  },
);

test("an app that could not be started needs no stopping", async () => {
  const app = startApp(join(folder, "nothing"));
  await vi.waitUntil(() => {
    try {
      app.checkRunning();
      return false;
    } catch {
      return true;
    }
  });
  await app.stop();
});

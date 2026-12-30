// @vitest-environment node
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";

const packages = fileURLToPath(new URL("../../../packages/", import.meta.url));

// The script finds everything from where it is itself, so a copy fills a folder of its own.
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mw-prepare-"));
  await mkdir(join(root, "apps/desktop/scripts"), { recursive: true });
  await mkdir(join(root, "packages"));
  const script = "apps/desktop/scripts/prepare-runtime.mjs";
  await cp(fileURLToPath(new URL("prepare-runtime.mjs", import.meta.url)), join(root, script));
});
afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

function prepare() {
  const script = join(root, "apps/desktop/scripts/prepare-runtime.mjs");
  // As for Linux, so that nothing is downloaded.
  const env = { ...process.env, TAURI_ENV_PLATFORM: "linux" };
  return spawnSync(process.execPath, [script], { encoding: "utf8", env });
}

test.each([
  ["no fonts folder", ""],
  ["a fonts folder without fonts.css", "fonts/figtree"],
])("fails with a sentence when there is %s", async (_case, folder) => {
  await mkdir(join(root, "packages/engine-hyperframes", folder), { recursive: true });
  const { status, stderr } = prepare();
  expect(stderr).toMatch(/Error: The fonts for the graphics are missing: there is no .*fonts\.css/);
  expect(status).toBe(1);
});

test("fills the folder with the plugin, the fonts and all their licences", async () => {
  // A junction needs no special rights on Windows.
  for (const name of ["helper", "engine-hyperframes"]) {
    await symlink(join(packages, name), join(root, "packages", name), "junction");
  }
  const { status, stderr } = prepare();
  expect(stderr).toBe("");
  expect(status).toBe(0);

  const runtime = join(root, "apps/desktop/src-tauri/resources/runtime");
  const fonts = join(runtime, "fonts");
  expect((await readdir(fonts, { recursive: true })).sort()).toEqual(
    (await readdir(join(packages, "engine-hyperframes/fonts"), { recursive: true })).sort(),
  );
  const css = await readFile(join(fonts, "fonts.css"), "utf8");
  const files = [...css.matchAll(/url\("([^"]+)"\)/g)].map(([, file]) => file as string);
  expect(files.length).toBeGreaterThan(8);
  for (const folder of new Set(files.map((file) => file.split("/")[0] as string))) {
    expect(await readdir(join(fonts, folder))).toContain("LICENSE.txt");
  }

  const plugin = join(runtime, "node_modules/@motionwright/engine-hyperframes");
  // The first is for the notices alone, and stays out of the installer.
  const kept = join(root, "apps/desktop/node_modules/.notices/engine-licences.json");
  for (const list of [kept, join(plugin, "font-licences.json")]) {
    expect(JSON.parse(await readFile(list, "utf8")).length, list).toBeGreaterThan(7);
  }
  expect(await readdir(plugin)).not.toContain("licences.json");
}, 60_000);

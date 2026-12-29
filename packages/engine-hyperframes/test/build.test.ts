import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Engine } from "@motionwright/engine-api";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { FRAME_RATE, neverCancelled, newProject, readPixels } from "./tools.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let folder: string;
let project: Awaited<ReturnType<typeof newProject>>;
beforeAll(async () => {
  // Far from any node_modules, so that the built plugin has only what is in its own folder.
  folder = await mkdtemp(join(tmpdir(), "mw-plugin-"));
  const build = fileURLToPath(new URL("../build.mjs", import.meta.url));
  execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", build, folder]);
  project = await newProject();
});
afterAll(async () => {
  await project?.remove();
  await rm(folder, { recursive: true, force: true });
});

test("the built plugin works with nothing else around it", async () => {
  const { exports } = JSON.parse(await readFile(join(folder, "package.json"), "utf8"));
  const file = pathToFileURL(join(folder, exports["."])).href;
  const { hyperframes }: { hyperframes: Engine } = await import(/* @vite-ignore */ file);
  const { ctx, root, target } = project;

  const made = join(root, "graphics", "from the built plugin");
  await hyperframes.create(ctx, { folder: made, length: 45, frameRate: FRAME_RATE });
  const description = await hyperframes.describe(ctx, { folder: made, frameRate: FRAME_RATE });
  expect(description).toMatchObject({ length: 45, problems: [] });

  const output = join(root, "built.mov");
  const range = { from: 0, to: 2, format: "prores4444", output } as const;
  await hyperframes.render(ctx, { ...target, ...range, folder: made }, neverCancelled());
  expect((await readPixels(ctx, output, 640)).at(256, 180)[3]).toBeGreaterThan(120);

  const preview = await hyperframes.preparePreview(ctx, { ...target, folder: made });
  const added = await readdir(join(preview.root, "motionwright"));
  expect(added).toEqual(expect.arrayContaining(["follow-page.js", "hyperframes.js", "preview.js"]));
});

test("the built plugin holds no program, and no path that Windows would find too long", async () => {
  const files = (await readdir(folder, { recursive: true, withFileTypes: true }))
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(folder.length + 1));
  expect(files.filter((name) => !/\.(js|json|html)$/.test(name))).toEqual([]);
  expect(Math.max(...files.map((name) => name.length))).toBeLessThan(100);
});

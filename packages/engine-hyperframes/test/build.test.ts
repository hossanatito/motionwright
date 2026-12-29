import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Engine } from "@motionwright/engine-api";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { FRAME_RATE, neverCancelled, newProject, readPixels, TEST_TEMPLATE } from "./tools.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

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
  await hyperframes.create(ctx, { folder: made, ...TEST_TEMPLATE, length: 45 });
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

// Its licence forbids what MotionWright is. HyperFrames' own file names it often, as it works with a
// page's GSAP, so this looks for what is only in GSAP itself: its notice, its address and its words.
test("no shipped file contains GSAP", async () => {
  const files = (await readdir(folder, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  expect(files.length).toBeGreaterThan(5);
  const found = [];
  for (const file of files) {
    const text = await readFile(file, "utf8");
    const own = text.match(/GreenSock|gsap\.com|TweenLite|Missing plugin\? gsap/i);
    if (own || /gsap/i.test(basename(file))) found.push(`${file}: ${own}`);
  }
  expect(found).toEqual([]);

  const { dependencies, devDependencies } = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  expect({ ...dependencies, ...devDependencies }).not.toHaveProperty("gsap");
});

// The app shows this list to people, as the licences ask for.
test("lists every package that is in the built plugin, with its licence", async () => {
  const list: Record<string, string>[] = JSON.parse(
    await readFile(join(folder, "licences.json"), "utf8"),
  );
  for (const { name, version, license, text } of list) {
    expect({ name, version, license, text }, name).toEqual({
      name: expect.stringMatching(/^[@a-z]/),
      version: expect.stringMatching(/^(as in \S+ )?\d+\.\d+\.\d+/),
      license: expect.stringMatching(/^(MIT|ISC|Apache-2\.0|BSD-[23]-Clause)$/),
      text: expect.stringMatching(/copyright[\s\S]{200}/i),
    });
  }
  const listed = list.map(({ name, version }) => `${name} ${version}`);

  // The bundler notes the file that each part of the bundle comes from.
  const bundle = await readFile(join(folder, "lib/index.js"), "utf8");
  const places = bundle.matchAll(
    /^\/\/ .*\.pnpm\/[^/]+?@(\d[^/_]*)[^/]*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//gm,
  );
  const bundled = new Set([...places].map(([, version, name]) => `${name} ${version}`));
  expect(bundled.size).toBeGreaterThan(15);
  expect([...bundled].filter((entry) => !listed.includes(entry))).toEqual([]);

  // Two files come with others' code already in them.
  const inside = (outer: string) =>
    list.filter((entry) => entry.inside === outer).map(({ name }) => name);
  expect(listed).toContain("@hyperframes/core 0.10.80");
  expect(inside("@hyperframes/core").sort()).toEqual(
    ["@chenglou/pretext", "nanoid", "picocolors", "postcss"].sort(),
  );
  const vendored = [...bundle.matchAll(/^\/\/ .*\/third_party\/([^/]+)\//gm)].map(
    ([, name]) => name,
  );
  expect(inside("puppeteer-core").sort()).toEqual([...new Set(vendored)].sort());
  expect(vendored).toContain("rxjs");

  // Neither says which versions those are, except of PostCSS, and theirs is not it.
  const unstated = list.filter(({ name, inside }) => inside && name !== "postcss");
  expect(unstated.length).toBeGreaterThan(5);
  for (const { name, inside, version } of unstated) {
    const outer = listed.find((entry) => entry.startsWith(`${inside} `));
    expect(version, name).toBe(`as in ${outer}`);
  }
});

test("the built plugin holds no program, and no path that Windows would find too long", async () => {
  const files = (await readdir(folder, { recursive: true, withFileTypes: true }))
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(folder.length + 1));
  expect(files.filter((name) => !/\.(js|json|html)$/.test(name))).toEqual([]);
  expect(Math.max(...files.map((name) => name.length))).toBeLessThan(100);
});

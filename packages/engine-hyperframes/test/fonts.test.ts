import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const FONTS = fileURLToPath(new URL("../fonts/", import.meta.url));

let css: string;
let files: string[];
let plugin: string;
beforeAll(async () => {
  css = await readFile(join(FONTS, "fonts.css"), "utf8");
  files = await filesIn(FONTS);
  plugin = await mkdtemp(join(tmpdir(), "mw-plugin-fonts-"));
  const build = fileURLToPath(new URL("../build.mjs", import.meta.url));
  execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", build, plugin]);
});
afterAll(async () => {
  if (plugin) await rm(plugin, { recursive: true, force: true });
});

/** Every file in a folder, with forward slashes. */
async function filesIn(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .sort();
}

const faces = () => css.match(/@font-face \{[\s\S]*?\}/g) ?? [];
const familyOf = (face: string) => face.match(/font-family: "([^"]+)"/)?.[1] ?? "";
const families = () => [...new Set(faces().map(familyOf))].sort();

test("ships eight families, and only font files that are used", async () => {
  expect(families()).toHaveLength(8);
  const named = new Set([...css.matchAll(/url\("([^"]+)"\)/g)].map(([, path]) => path as string));
  expect(files.filter((path) => path.endsWith(".woff2"))).toEqual([...named].sort());
  let size = 0;
  for (const path of named) {
    const file = await readFile(join(FONTS, path));
    expect(file.subarray(0, 4).toString(), path).toBe("wOF2");
    // The file says how long it is, so one that was cut off is noticed.
    expect(file.readUInt32BE(8), path).toBe(file.length);
    size += file.length;
  }
  // Every preview gets a copy of them all.
  expect(size).toBeLessThan(1_000_000);
});

test("every family can write Arabic", () => {
  const arabic = faces().filter((face) => /unicode-range:[^;]*U\+621-63A/.test(face));
  expect([...new Set(arabic.map(familyOf))].sort()).toEqual(families());
  // Seven borrow the letters, and must not take their spaces too, which would be of another width.
  const borrowed = arabic.filter((face) => familyOf(face) !== "Cairo");
  expect(borrowed.filter((face) => /U\+(20|A0),/.test(face)).map(familyOf)).toEqual([]);
});

test("each family comes with an open licence, which the built plugin lists", async () => {
  const folders = new Set(
    files.filter((path) => path.includes("/")).map((path) => path.split("/")[0]),
  );
  expect(folders.size).toBe(8);
  for (const folder of folders) {
    const text = await readFile(join(FONTS, `${folder}/LICENSE.txt`), "utf8");
    expect(text, folder).toMatch(/^Copyright[\s\S]+SIL OPEN FONT LICENSE Version 1\.1/);
  }
  const listed: Record<string, string>[] = JSON.parse(
    await readFile(join(plugin, "font-licences.json"), "utf8"),
  );
  expect(listed.map(({ name }) => name)).toEqual(families());
  for (const { name, version, license, text } of listed) {
    expect({ version, license, text }, name).toEqual({
      version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
      license: "OFL-1.1",
      text: expect.stringMatching(/copyright[\s\S]{2000}/i),
    });
  }
});

test("the built plugin holds the fonts", async () => {
  expect(await filesIn(join(plugin, "fonts"))).toEqual(files);
});

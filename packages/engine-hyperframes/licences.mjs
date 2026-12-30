// Finds which packages are really in the built plugin, and their licences.
import { existsSync, realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";

/**
 * What HyperFrames has already put into its runtime file, which does not say so itself. Found by
 * reading that file; look again when HyperFrames is upgraded. Each one's `mark` is text of its own.
 */
const IN_HYPERFRAMES = {
  version: "0.10.80",
  packages: [
    { name: "postcss", mark: /CssSyntaxError[\s\S]*?this\.version="([\d.]+)"/ },
    { name: "nanoid", from: "postcss", mark: /useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF/ },
    { name: "picocolors", from: "postcss", mark: /isColorSupported:!1,reset:/ },
    { name: "@chenglou/pretext", mark: /prepareWithSegments:/ },
  ],
};

/**
 * Every package in the bundle or in the runtime file: `{ name, version, license, text }`, and
 * `inside` for one that came as part of another. `inputs` are the bundle's files.
 */
export async function findLicences({ here, inputs, runtime }) {
  const folders = new Set();
  const vendored = new Map();
  for (const input of inputs) {
    const file = resolve(here, input);
    folders.add(await packageFolder(file));
    // Puppeteer keeps copies of other packages, each in one file that begins with its licence.
    if (file.split(/[\\/]/).includes("third_party")) vendored.set(basename(dirname(file)), file);
  }

  const core = findPackage("@hyperframes/core", join(here, "package.json"));
  folders.add(core);
  const found = [];
  for (const folder of folders) {
    const { name, version, license, author } = await readPackage(folder);
    // The app's own.
    if (name.startsWith("@motionwright/")) continue;
    found.push({ name, version, license, ...(await licenceText(folder, license, author)) });
  }

  const versionOf = (name) => found.find((entry) => entry.name === name)?.version;
  for (const [name, file] of vendored) {
    const text = noticesIn(await readFile(file, "utf8"));
    const license = /Apache License/.test(text) ? "Apache-2.0" : "MIT";
    if (!text) throw new Error(`No licence found in ${file}`);
    // Puppeteer does not say which version of it this is.
    found.push({
      name,
      version: `as in puppeteer-core ${versionOf("puppeteer-core")}`,
      license,
      inside: "puppeteer-core",
      text,
    });
  }

  if (versionOf("@hyperframes/core") !== IN_HYPERFRAMES.version) {
    throw new Error(
      "HyperFrames has changed: look again at which packages are in its runtime file",
    );
  }
  for (const { name, from, mark } of IN_HYPERFRAMES.packages) {
    const seen = runtime.match(mark);
    if (!seen) throw new Error(`${name} is not in HyperFrames' runtime file any more`);
    const outer = from ? findPackage(from, join(core, "package.json")) : core;
    const folder = findPackage(name, join(outer, "package.json"));
    const { license, author } = await readPackage(folder);
    const text = await licenceText(folder, license, author);
    // Only PostCSS says which version it is.
    const version = seen[1] ?? `as in @hyperframes/core ${IN_HYPERFRAMES.version}`;
    found.push({ name, version, license, inside: "@hyperframes/core", ...text });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name, "en"));
}

/**
 * The font families in a folder like `fonts/`: `{ name, version, license, text }`, by name. Its
 * `fonts.css` names each one with the package it is from, above the files, which are in a folder
 * together with their licence.
 */
export async function findFontLicences(folder) {
  const css = await readFile(join(folder, "fonts.css"), "utf8");
  const found = new Map();
  for (const [, name, version] of css.matchAll(/^\/\* (.+), from @\S+ ([\d.]+) \*\/$/gm)) {
    found.set(name, { name, version });
  }
  for (const [face] of css.matchAll(/@font-face \{[\s\S]*?\}/g)) {
    const name = face.match(/font-family: "([^"]+)"/)[1];
    const entry = found.get(name);
    if (!entry) throw new Error(`fonts.css does not say which package ${name} is from`);
    // The last is the family's own. Those before it may be borrowed from another family.
    const [own] = face.match(/url\("([^"]+)"\)/)[1].split("/");
    entry.text = (await readFile(join(folder, own, "LICENSE.txt"), "utf8")).trim();
    entry.license = fontLicence(entry.text);
    if (!entry.license) throw new Error(`${name} has a licence that the app does not allow`);
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name, "en"));
}

function fontLicence(text) {
  if (/SIL OPEN FONT LICENSE Version 1\.1/.test(text)) return "OFL-1.1";
  if (/Apache License\s+Version 2\.0/.test(text)) return "Apache-2.0";
  return undefined;
}

/** The folder of the package that a file belongs to. */
async function packageFolder(file) {
  for (let folder = dirname(file); ; folder = dirname(folder)) {
    if (folder === dirname(folder)) throw new Error(`${file} is in no package`);
    if (!existsSync(join(folder, "package.json"))) continue;
    // Some packages have more of these, which only say how to load a part of them.
    const { name, version } = await readPackage(folder);
    if (name && version) return folder;
  }
}

/** The folder of a package that the one with this package.json depends on. */
function findPackage(name, asked) {
  const places = createRequire(asked)
    .resolve.paths(name)
    .map((place) => join(place, name));
  const folder = places.find((place) => existsSync(join(place, "package.json")));
  if (!folder) throw new Error(`${name} is not installed for ${asked}`);
  // pnpm links to packages, and puts what one depends on beside its real folder.
  return realpathSync(folder);
}

async function readPackage(folder) {
  const read = JSON.parse(await readFile(join(folder, "package.json"), "utf8"));
  // HyperFrames gives its licence only as a file.
  if (read.name === "@hyperframes/core") read.license ??= "Apache-2.0";
  return read;
}

async function licenceText(folder, license, author) {
  const file = (await readdir(folder)).find((name) => /^licen[cs]e/i.test(name));
  if (file) return { text: (await readFile(join(folder, file), "utf8")).trim() };
  // Google's packages name the licence and leave out its text. What is put together here is marked,
  // so that the app's notices use the text of the project itself.
  if (license !== "Apache-2.0") throw new Error(`No licence found in ${folder}`);
  const apache = await readFile(new URL("../../LICENSE", import.meta.url), "utf8");
  const [terms] = apache.split(/\n\s*APPENDIX/);
  return { text: `Copyright ${author?.name ?? author}\n\n${terms.trim()}`, composed: true };
}

/** The comments in a file that give a licence. */
function noticesIn(source) {
  const comments = source.match(/\/\*[\s\S]*?\*\//g) ?? [];
  return comments
    .filter((text) => /Apache License|Permission (is hereby granted|to use)/.test(text))
    .map((text) => text.replaceAll("\r", "").replace(/^\/\*+\s*\n?|\s*\*+\/$/g, ""))
    .join("\n\n");
}

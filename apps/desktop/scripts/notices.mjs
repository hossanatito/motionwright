// Writes THIRD-PARTY-NOTICES.txt for the Windows installer: the name, version, licence and licence
// text of everything in it that others made. It reads what was built and what is installed, and
// needs no network. `pnpm build` runs it (write-notices.mjs), so the installer is not built if anything is missing:
// a text, or a licence that is not in licences/allowed.json.
//
// Where each part of the list comes from:
// - the program: `cargo tree` for Windows, without build and test tools and without macros;
// - the Rust standard library: the libraries Rust has for Windows, and Rust's own notices;
// - the window: the modules that vite put into its bundle (record-bundle.mjs);
// - the helper: the files that esbuild put into its bundle;
// - the video engine and its fonts: licences.json and font-licences.json, written when it is built;
// - the window's font, Node, and what licences/extras.json adds.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TARGET = "x86_64-pc-windows-msvc";
const GROUPS = [
  "The program (Rust)",
  "The Rust standard library",
  "The window",
  "The video engine and the helper",
  "Fonts",
  "Node.js",
  "The installer",
];
const LICENCES = fileURLToPath(new URL("licences/", import.meta.url));

/** Line ends and trailing spaces differ from one computer and package to the next. */
const plain = (text) =>
  text
    .replaceAll("\r", "")
    .replace(/^\uFEFF/, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/^\n+|\s+$/g, "");

const readText = async (file) => plain(await readFile(file, "utf8"));
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const entries = async (folder) =>
  (await readdir(folder, { withFileTypes: true })).sort((a, b) => byName(a.name, b.name));

/**
 * Whether `name` may be shipped under this licence expression, such as `MIT OR Apache-2.0`. `/`
 * is how older crates write OR. An entry with `only` is for the packages it names.
 */
export function isAllowed(expression, name, allowed) {
  const tokens = (expression ?? "").replaceAll("/", " OR ").match(/\(|\)|[^\s()]+/g) ?? [];
  let at = 0;
  let broken = tokens.length === 0;
  const one = () => {
    if (tokens[at] === "(") {
      at++;
      const inner = either();
      if (tokens[at++] !== ")") broken = true;
      return inner;
    }
    let id = tokens[at++];
    if (!id || /^(AND|OR|WITH|\))$/.test(id)) broken = true;
    if (tokens[at] === "WITH") {
      id = `${id} WITH ${tokens[at + 1]}`;
      at += 2;
    }
    const entry = allowed[id];
    return Boolean(entry) && (!entry.only || entry.only.includes(name));
  };
  const both = () => {
    let result = one();
    while (tokens[at] === "AND") {
      at++;
      result = one() && result;
    }
    return result;
  };
  const either = () => {
    let result = both();
    while (tokens[at] === "OR") {
      at++;
      result = both() || result;
    }
    return result;
  };
  const result = either();
  return result && !broken && at === tokens.length;
}

/** What is wrong with a component, as sentences. */
function judge({ name, version, license, texts }, allowed) {
  const problems = [];
  if (texts.length === 0) problems.push(`${name} ${version} comes with no licence text`);
  if (!isAllowed(license, name, allowed)) {
    const under = license || "no licence that it names";
    problems.push(
      `${name} ${version} is under ${under}, which is not in scripts/licences/allowed.json`,
    );
  }
  return problems;
}

/** The licence files of a package: all of them for a crate, which may have others' code inside. */
async function licenceFiles(folder, deep) {
  const found = [];
  let hasLicence = false;
  const look = async (inside, depth) => {
    for (const entry of await entries(inside)) {
      const file = join(inside, entry.name);
      if (entry.isDirectory()) {
        const skipped = /^(tests?|examples|benches|target|node_modules)$/.test(entry.name);
        if (deep && !skipped && depth < 4) await look(file, depth + 1);
      } else if (
        /^(licen[cs]e|copying|unlicense|notice|copyright)([-_.].*)?$/i.test(entry.name) &&
        !/\.(rs|js|ts|json|toml|html)$/i.test(entry.name)
      ) {
        const text = await readText(file);
        // A file that only says where the licence is does not count as one.
        if (/^(licen[cs]e|copying|unlicense)/i.test(entry.name) && text.length > 200) {
          hasLicence = true;
        }
        // Vite adds the licences of all it was built with, most of which are not in the app.
        found.push(plain(text.split(/^# Licenses of bundled dependencies/m)[0]));
      }
    }
  };
  await look(folder, 0);
  return hasLicence ? found : [];
}

/** For a package without a licence file: the text that was fetched from its project. */
async function borrowedText(name, version, borrowed, texts) {
  const entry = borrowed.find((one) => one.for === name && one.version === version);
  if (!entry) return { texts: [] };
  return { texts: [await readText(join(texts, entry.file))], from: entry.from };
}

/** `crates`: `{ name, version, license, folder }`. */
export async function crateComponents({ crates, allowed, borrowed, texts = LICENCES }) {
  const components = [];
  const problems = [];
  for (const { name, version, license, folder } of crates) {
    let found = { texts: await licenceFiles(folder, true) };
    if (found.texts.length === 0) found = await borrowedText(name, version, borrowed, texts);
    const source = `https://crates.io/crates/${name}/${version}`;
    const component = { group: GROUPS[0], name, version, license, source, ...found };
    components.push(component);
    problems.push(...judge(component, allowed));
  }
  return { components, problems };
}

/**
 * What the video engine's own build listed, in licences.json. Where a package had no licence file,
 * that build put a text together and marked it `composed`; such a text does not count here.
 */
export async function engineComponents({ list, allowed, borrowed, texts = LICENCES }) {
  const components = [];
  const problems = [];
  for (const { name, version, license, text, composed } of list) {
    const found = composed
      ? await borrowedText(name, version, borrowed, texts)
      : { texts: [plain(text)] };
    const component = { group: GROUPS[3], name, version, license, ...found };
    components.push(component);
    problems.push(...judge(component, allowed));
  }
  return { components, problems };
}

/** Code of others that a package carries in a folder of its own, and what to call it. */
const VENDORED = {
  "@tauri-apps/api external/tslib/tslib.es6.js": { name: "tslib", license: "0BSD" },
};

/**
 * The packages that the files of a bundle are from. `modules` are paths from the repository's
 * root, or a bundler's own names, which `virtual` gives the folder of the package for.
 */
export async function bundleComponents({
  repo,
  modules,
  virtual = {},
  group = "The window",
  allowed,
  borrowed,
  texts = LICENCES,
}) {
  const packages = new Map();
  const components = [];
  const problems = [];
  for (const module of modules) {
    if (module.startsWith("\0")) {
      if (virtual[module]) packages.set(virtual[module], true);
      else problems.push(`The bundler added ${JSON.stringify(module)}, which is from no package`);
      continue;
    }
    const file = resolve(repo, module.split("?")[0]);
    const path = relative(repo, file).replaceAll("\\", "/");
    if (!path.split("/").includes("node_modules")) {
      // The app's own.
      if (!/^(apps|packages)\//.test(path)) {
        problems.push(`${path} is in a bundle, and is neither the app's own nor a package's`);
      }
      continue;
    }
    const folder = packageFolder(file);
    if (!folder) {
      problems.push(`${path} is in no package`);
      continue;
    }
    packages.set(folder, true);
    const inner = relative(folder, file).replaceAll("\\", "/");
    if (!/(^|\/)(external|third_party|vendor)\//.test(inner)) continue;
    const { name } = await readJson(join(folder, "package.json"));
    const known = VENDORED[`${name} ${inner}`];
    if (!known) {
      problems.push(`${name} carries others' code that nobody has looked at: ${inner}`);
      continue;
    }
    const comments = (await readFile(file, "utf8")).match(/\/\*[\s\S]*?\*\//g) ?? [];
    const notice = comments.filter((comment) => /Permission/.test(comment)).join("\n\n");
    const { version } = await readJson(join(folder, "package.json"));
    const component = {
      group,
      ...known,
      version: `as in ${name} ${version}`,
      texts: notice ? [plain(notice)] : [],
    };
    components.push(component);
    problems.push(...judge(component, allowed));
  }
  for (const folder of packages.keys()) {
    const { name, version, license } = await readJson(join(folder, "package.json"));
    let found = { texts: await licenceFiles(folder, false) };
    if (found.texts.length === 0) found = await borrowedText(name, version, borrowed, texts);
    const component = { group, name, version, license, ...found };
    components.push(component);
    problems.push(...judge(component, allowed));
  }
  return { components, problems };
}

/** The folder of the package that a file belongs to. */
function packageFolder(file) {
  for (let folder = dirname(file); folder !== dirname(folder); folder = dirname(folder)) {
    if (!existsSync(join(folder, "package.json"))) continue;
    // Some packages have more of these, which only say how to load a part of them.
    const { name, version } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
    if (name && version) return folder;
  }
}

/** Parts of Rust's own tree, and libraries that no program for users is linked with. */
const IN_RUST =
  /^(alloc|core|std|std_detect|panic_abort|panic_unwind|unwind|compiler_builtins|sysroot|rustc_std_workspace_\w+)$/;
const NOT_LINKED = /^(proc_macro|test|getopts|profiler_builtins|rustc_literal_escaper)$/;

const decoded = (html) =>
  html
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&amp;", "&");

/** The standard library, which is in every Rust program, as Rust's own notices tell of it. */
export async function stdComponents({ sysroot, version, allowed }) {
  const libraries = await readdir(join(sysroot, "lib/rustlib", TARGET, "lib"));
  const linked = libraries
    .map((file) => file.match(/^lib(\w+?)-[0-9a-f]+\.rlib$/)?.[1])
    .filter((name) => name && !NOT_LINKED.test(name))
    .sort(byName);
  const docs = join(sysroot, "share/doc/rust");
  const html = await readFile(join(docs, "COPYRIGHT-library.html"), "utf8");
  const [own, others] = html.split(/<h2 id="out-of-tree-dependencies">/);
  if (others === undefined) throw new Error("Rust's COPYRIGHT-library.html has changed its shape");
  const problems = [];

  const found = (label) => [
    ...new Set([...own.matchAll(new RegExp(`<b>${label}:</b> ([^<]*)`, "g"))].map((m) => m[1])),
  ];
  const licences = found("License");
  const texts = [
    found("Copyright")
      .map((line) => `Copyright: ${decoded(line)}`)
      .join("\n"),
  ];
  const ids = licences.join(" ").match(/[\w.-]+/g) ?? [];
  for (const id of [...new Set(ids)].filter((id) => !/^(AND|OR|WITH)$/.test(id)).sort(byName)) {
    const file = join(docs, "licenses", `${id}.txt`);
    if (existsSync(file)) texts.push(await readText(file));
    else problems.push(`Rust comes with no text for ${id}`);
  }
  const library = {
    group: GROUPS[1],
    name: "Rust standard library",
    version,
    license: licences.map((one) => `(${one})`).join(" AND "),
    texts,
    source: "https://github.com/rust-lang/rust",
  };
  problems.push(...judge(library, allowed));
  const components = [library];

  const sections = others.split("<h3>📦 ").slice(1);
  for (const library of linked.filter((name) => !IN_RUST.test(name))) {
    const name = library.replaceAll("_", "-");
    const own = sections.filter((section) => new RegExp(`^${name}-\\d[^<]*</h3>`).test(section));
    if (own.length === 0) problems.push(`Rust's notices say nothing of its library ${library}`);
    // Where Rust lists more than one version, it does not say which is in the library.
    for (const section of own) {
      const component = {
        group: GROUPS[1],
        name,
        version: section.match(/^[^<]*?-(\d[^<]*)<\/h3>/)[1],
        license: section.match(/<b>License:<\/b> ([^<]*)/)?.[1].trim(),
        texts: [...section.matchAll(/<pre>([\s\S]*?)<\/pre>/g)].map((m) => plain(decoded(m[1]))),
      };
      components.push(component);
      problems.push(...judge(component, allowed));
    }
  }
  return { components, problems };
}

/** The window's own font, and the families the graphics have. */
export async function fontComponents({ publicFolder, css, engineFonts, runtimeFonts, allowed }) {
  const components = [];
  const problems = [];
  const fonts = join(publicFolder, "fonts");
  for (const folder of existsSync(fonts) ? await entries(fonts) : []) {
    const version = css.match(/@fontsource\/ibm-plex-sans (\d+\.\d+\.\d+)/)?.[1];
    const licence = join(fonts, folder.name, "LICENSE.txt");
    if (folder.name !== "ibm-plex-sans" || !version || !existsSync(licence)) {
      problems.push(`public/fonts/${folder.name} is a font that scripts/notices.mjs does not know`);
      continue;
    }
    const text = await readText(licence);
    const license = /SIL Open Font License, Version 1\.1/i.test(text) ? "OFL-1.1" : "";
    components.push({ group: "Fonts", name: "IBM Plex Sans", version, license, texts: [text] });
  }
  for (const { name, version, license, text } of engineFonts) {
    components.push({ group: "Fonts", name, version, license, texts: [plain(text)] });
  }
  // A folder that the list does not tell of would be shipped without its licence being named.
  const listed = new Set(engineFonts.map(({ text }) => plain(text)));
  for (const folder of existsSync(runtimeFonts) ? await entries(runtimeFonts) : []) {
    if (!folder.isDirectory()) continue;
    const licence = join(runtimeFonts, folder.name, "LICENSE.txt");
    if (!existsSync(licence) || !listed.has(await readText(licence))) {
      problems.push(`The font folder ${folder.name} is not in font-licences.json`);
    }
  }
  for (const component of components) problems.push(...judge(component, allowed));
  return { components, problems };
}

function render(components) {
  const listed = new Map();
  for (const component of components) {
    const key = [GROUPS.indexOf(component.group), component.name, component.version].join("\0");
    listed.set(key, component);
  }
  const sorted = [...listed].sort(([a], [b]) => byName(a, b)).map(([, component]) => component);
  const texts = new Map();
  const lines = [
    "THIRD-PARTY NOTICES",
    "",
    "MotionWright is under the Apache License 2.0 (LICENSE.txt). It comes with the work of others,",
    "listed here with their licences. The numbers name the licence texts in the second part.",
    "Chrome and FFmpeg are not in this installer. MotionWright downloads them on your computer,",
    "and each comes with its own licence.",
    "",
    "PART 1: WHAT IS INCLUDED",
  ];
  let group;
  for (const component of sorted) {
    if (component.group !== group) {
      group = component.group;
      lines.push("", `## ${group}`, "");
    }
    const numbers = component.texts.map((text) => {
      if (!texts.has(text)) texts.set(text, texts.size + 1);
      return texts.get(text);
    });
    const { name, version, license, source, from } = component;
    lines.push(`${name} ${version} | ${license} | text ${numbers.join(", ")}`);
    if (source) lines.push(`  Source: ${source}`);
    if (from) lines.push(`  It has no licence file of its own. The text is from ${from}`);
  }
  lines.push("", "PART 2: LICENCE TEXTS");
  for (const [text, number] of texts) {
    lines.push("", "-".repeat(78), `Text ${number}`, "-".repeat(78), "", text);
  }
  return `${lines.join("\n")}\n`;
}

/** Writes the file, or says all that is wrong and leaves none. */
export async function writeNotices({ file, components, problems }) {
  await rm(file, { force: true });
  const banned = components
    .filter(({ name }) => /gsap|remotion/i.test(name))
    .map(({ name }) => `${name} must not be in the installer. Stop and tell the owner.`);
  const all = [...new Set([...banned, ...problems])];
  if (all.length > 0) {
    throw new Error(`The third-party notices cannot be written:\n${all.join("\n")}`);
  }
  await writeFile(file, render(components));
}

/** What tauri.conf.json and the runtime folder put into the installer. Anything new is unlisted. */
async function unknownFiles(desktop, runtime) {
  const problems = [];
  const { bundle } = await readJson(join(desktop, "src-tauri/tauri.conf.json"));
  const resources = Object.keys(bundle.resources).join(", ");
  if (resources !== "resources/runtime/, ../../../LICENSE" || bundle.externalBin) {
    problems.push(`tauri.conf.json ships something new: add it to scripts/notices.mjs`);
  }
  const known = [
    ...["THIRD-PARTY-NOTICES.txt", "fonts", "helper.mjs", "node_modules"],
    ...["node", "node.exe", "node-LICENSE.txt"],
  ];
  for (const { name } of await entries(runtime)) {
    if (!known.includes(name)) problems.push(`runtime/${name} is not in scripts/notices.mjs`);
  }
  const scoped = await readdir(join(runtime, "node_modules/@motionwright"));
  const top = await readdir(join(runtime, "node_modules"));
  if (top.join() !== "@motionwright" || scoped.join() !== "engine-hyperframes") {
    problems.push("runtime/node_modules holds a package that scripts/notices.mjs does not know");
  }
  return problems;
}

function rustCrates(repo) {
  const cargo = (...args) =>
    execFileSync("cargo", [...args, "--offline", "--locked"], {
      cwd: repo,
      encoding: "utf8",
      maxBuffer: 1 << 28,
    });
  const tree = cargo(
    ...["tree", "--target", TARGET, "--package", "motionwright-desktop"],
    ...["--edges", "normal,no-proc-macro", "--features", "tauri/custom-protocol"],
    ...["--prefix", "none", "--format", "{p}|{l}"],
  );
  const { packages } = JSON.parse(
    cargo("metadata", "--format-version", "1", "--filter-platform", TARGET),
  );
  const known = new Map(packages.map((one) => [`${one.name} v${one.version}`, one]));
  const crates = new Map();
  for (const line of tree.split("\n").filter(Boolean)) {
    const [place, license] = line.replace(" (*)", "").split("|");
    const id = place.split(" ").slice(0, 2).join(" ");
    const found = known.get(id);
    if (!found) throw new Error(`cargo metadata does not know ${id}`);
    // The app's own have no source.
    if (!found.source) continue;
    const { name, version, manifest_path } = found;
    crates.set(id, { name, version, license, folder: dirname(manifest_path) });
  }
  return [...crates.values()];
}

export async function writeInstallerNotices() {
  // Tauri names the system it is building for. Only the Windows installer is given out.
  const target = process.env.TAURI_ENV_PLATFORM;
  if (target && target !== "windows") {
    console.log("The third-party notices are made for the Windows installer only.");
    return;
  }
  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  const desktop = join(repo, "apps/desktop");
  const helper = join(repo, "packages/helper");
  const runtime = join(desktop, "src-tauri/resources/runtime");
  const plugin = join(runtime, "node_modules/@motionwright/engine-hyperframes");
  const file = join(runtime, "THIRD-PARTY-NOTICES.txt");
  await rm(file, { force: true });
  const needed = async (path, how) => {
    if (!existsSync(path)) throw new Error(`There is no ${path}. ${how}`);
    return path.endsWith(".json") ? readJson(path) : readText(path);
  };
  const allowed = await readJson(join(LICENCES, "allowed.json"));
  const borrowed = await readJson(join(LICENCES, "borrowed.json"));
  const given = { allowed, borrowed };
  const components = [];
  const problems = [];
  const add = (result) => {
    components.push(...result.components);
    problems.push(...result.problems);
  };

  const crates = rustCrates(repo);
  add(await crateComponents({ ...given, crates }));
  const rustc = (...args) => execFileSync("rustc", args, { cwd: repo, encoding: "utf8" }).trim();
  const version = rustc("--version").split(" ")[1];
  add(await stdComponents({ ...given, sysroot: rustc("--print", "sysroot"), version }));

  // The bundlers add a little of their own code to what they make.
  const near = (from, name) =>
    dirname(createRequire(join(from, "package.json")).resolve(`${name}/package.json`));
  const vite = near(desktop, "vite");
  const virtual = {
    "\0vite/modulepreload-polyfill.js": vite,
    "\0rolldown/runtime.js": near(vite, "rolldown"),
  };
  const window = await needed(
    join(desktop, "node_modules/.notices/window.json"),
    "vite build writes it.",
  );
  add(await bundleComponents({ ...given, repo, modules: window, virtual }));
  const bundled = await needed(join(helper, "dist/bundled.json"), "prepare-runtime writes it.");
  const esbuild = "\0esbuild";
  add(
    await bundleComponents({
      ...given,
      repo,
      group: "The video engine and the helper",
      modules: [esbuild, ...bundled.map((path) => join(helper, path))],
      virtual: { [esbuild]: near(helper, "esbuild") },
    }),
  );

  const prepare = "pnpm prepare-runtime writes it.";
  const list = await needed(join(plugin, "licences.json"), prepare);
  add(await engineComponents({ ...given, list }));
  add(
    await fontComponents({
      ...given,
      publicFolder: join(desktop, "public"),
      css: await readFile(join(desktop, "src/fonts.css"), "utf8"),
      engineFonts: await needed(join(plugin, "font-licences.json"), prepare),
      runtimeFonts: join(runtime, "fonts"),
    }),
  );

  const node = {
    group: "Node.js",
    name: "Node.js",
    version: (await readText(join(repo, ".node-version"))).trim(),
    license: "LicenseRef-Node",
    texts: [
      await needed(
        join(runtime, "node-LICENSE.txt"),
        "pnpm prepare-runtime fetches it for Windows.",
      ),
    ],
  };
  components.push(node);
  problems.push(...judge(node, allowed));

  // What no list of packages tells of, each tied to the version of the package it comes with.
  const tools = {
    "@tauri-apps/cli": (await readJson(join(near(desktop, "@tauri-apps/cli"), "package.json")))
      .version,
  };
  for (const { name: crate, version } of crates) tools[crate] = version;
  for (const extra of await readJson(join(LICENCES, "extras.json"))) {
    const { group, name, version, license, source } = extra;
    if (tools[extra.with] !== extra.withVersion) {
      problems.push(
        `${extra.with} is not version ${extra.withVersion} any more: look again at ${name}`,
      );
      continue;
    }
    const texts = [];
    for (const one of extra.files) texts.push(await readText(join(LICENCES, one)));
    const component = { group, name, version, license, source, texts };
    components.push(component);
    problems.push(...judge(component, allowed));
  }

  problems.push(...(await unknownFiles(desktop, runtime)));
  await writeNotices({ file, components, problems });
  console.log(`Wrote ${components.length} notices to ${file}`);
}

// Gathers what the installer carries beside the program: the material the app reads, and the
// licences of what the page and the graphics are made with.

import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { ROOT, isMain } from "../tools/lib.mjs";

/** Everything the app reads. The exported video is not here: the app compares with `export-frames`. */
const MATERIAL = ["manifest.json", "footage.mp4", "hyperframes.webm", "remotion.webm", "sound.wav", "export-frames", "preview"];

const GSAP_NOTICE = `Copyright (c) 2008-2026, GreenSock. All rights reserved.
GSAP is used under GreenSock's standard "no charge" licence, which GreenSock publishes at
https://gsap.com/standard-license`;

/** What is in the installer, and where its licence is: a file of a package, or the text itself. */
const PARTS = [
  { name: "Inter", package: "@fontsource/inter", files: ["LICENSE"] },
  { name: "GSAP", package: "gsap", text: GSAP_NOTICE },
  { name: "HyperFrames", package: "@hyperframes/core", files: ["LICENSE"] },
  { name: "Remotion", package: "remotion", files: ["LICENSE.md", "THIRD_PARTY_LICENSES.md"] },
  { name: "Remotion Player", package: "@remotion/player", files: ["LICENSE.md"] },
  { name: "React", package: "react", files: ["LICENSE"] },
  { name: "React DOM", package: "react-dom", files: ["LICENSE"] },
  { name: "React's scheduler", package: "scheduler", files: ["LICENSE"] },
  { name: "Tauri", package: "@tauri-apps/api", files: ["LICENSE-APACHE-2.0", "LICENSE-MIT"] },
];

async function licences() {
  const sections = PARTS.map(async ({ name, package: from, files = [], text = "" }) => {
    const folder = path.join(ROOT, "node_modules", from);
    const { version } = JSON.parse(await readFile(path.join(folder, "package.json"), "utf8"));
    const texts = await Promise.all(files.map((file) => readFile(path.join(folder, file), "utf8")));
    return [`${"=".repeat(78)}\n${name} ${version}\n${"=".repeat(78)}`, text, ...texts].filter(Boolean).join("\n\n");
  });
  const title = "MotionWright Sync Test contains the works below. Each is under its own licence.";
  return `${[title, ...(await Promise.all(sections))].join("\n\n")}\n`;
}

/** Fills `out/material` and `out/licences` afresh. */
export async function installerFiles(material, out) {
  await rm(path.join(out, "material"), { recursive: true, force: true });
  await mkdir(path.join(out, "licences"), { recursive: true });
  for (const name of MATERIAL) await cp(path.join(material, name), path.join(out, "material", name), { recursive: true });
  await writeFile(path.join(out, "licences", "THIRD-PARTY-LICENCES.txt"), await licences());
}

if (isMain(import.meta.url)) {
  await installerFiles(path.join(import.meta.dirname, "public", "material"), path.join(ROOT, "src-tauri", "files"));
}

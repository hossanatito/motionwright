import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { installerFiles } from "./installer-files.mjs";

describe("installerFiles", () => {
  let folder: string;
  const at = (...parts: string[]) => path.join(folder, ...parts);

  beforeEach(() => {
    folder = mkdtempSync(path.join(os.tmpdir(), "sync-test-installer-"));
    mkdirSync(at("material", "export-frames"), { recursive: true });
    mkdirSync(at("material", "preview", "remotion"), { recursive: true });
    for (const file of ["manifest.json", "footage.mp4", "hyperframes.webm", "remotion.webm", "sound.wav", "export.mp4", "export-frames/0.png", "preview/remotion/index.html"]) {
      writeFileSync(at("material", file), file);
    }
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it("holds what the app reads, and not the exported video, which it does not", async () => {
    mkdirSync(at("out", "material"), { recursive: true });
    writeFileSync(at("out", "material", "old.mp4"), "from an earlier build");
    await installerFiles(at("material"), at("out"));
    for (const file of ["manifest.json", "footage.mp4", "sound.wav", "export-frames/0.png", "preview/remotion/index.html"]) {
      expect(readFileSync(at("out", "material", file), "utf8")).toBe(file);
    }
    expect(existsSync(at("out", "material", "export.mp4"))).toBe(false);
    expect(existsSync(at("out", "material", "old.mp4"))).toBe(false);
  });

  it("names the licence of everything the page and the graphics are made with", async () => {
    await installerFiles(at("material"), at("out"));
    const text = readFileSync(at("out", "licences", "THIRD-PARTY-LICENCES.txt"), "utf8");
    expect(text).toMatch(/Inter[^]*SIL OPEN FONT LICENSE/);
    expect(text).toMatch(/GSAP 3\.15\.1[^]*GreenSock[^]*https:\/\/gsap\.com\/standard-license/);
    expect(text).toMatch(/Remotion 4\.0\.552[^]*# Remotion License/);
    expect(text).toMatch(/React 19\.3\.1[^]*MIT License[^]*Meta Platforms/);
    expect(text).toMatch(/HyperFrames 0\.10\.80[^]*Apache License/);
  });

  it("stops the build when a part of the material is missing", async () => {
    rmSync(at("material", "sound.wav"));
    await expect(installerFiles(at("material"), at("out"))).rejects.toThrow(/sound\.wav/);
  });
});

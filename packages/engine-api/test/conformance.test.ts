import { tmpdir } from "node:os";
import { afterEach, expect, test, vi } from "vitest";
import { defineEngineTests, testContext } from "../src/conformance.js";
import { plainEngine } from "./plain-engine/engine.js";

defineEngineTests("plain", async () => ({
  engine: plainEngine,
  ctx: testContext(),
  template: "title",
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

test("says which tool is missing", () => {
  vi.stubEnv("PATH", tmpdir());
  vi.stubEnv("MW_CHROME_PATH", process.execPath);
  vi.stubEnv("MW_FFMPEG_PATH", "");
  vi.stubEnv("MW_FFPROBE_PATH", "");
  expect(testContext).toThrow(/FFmpeg: not found; install it or set MW_FFMPEG_PATH/);
  expect(testContext).not.toThrow(/Chrome:/);
});

test("says when a tool is not where it was said to be", () => {
  vi.stubEnv("MW_CHROME_PATH", "/nowhere/chrome");
  expect(testContext).toThrow(/Chrome: MW_CHROME_PATH points at \/nowhere\/chrome/);
});

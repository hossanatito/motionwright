import { existsSync } from "node:fs";
import { defineConfig } from "@playwright/test";

/**
 * The browser: the one that `MW_CHROME_PATH` names, as for the engine's tests, or the one that is
 * installed for Playwright on the build computer, or else the Chrome of this computer, which
 * GitHub's Windows, macOS and Linux machines all have.
 */
const forPlaywright = "/opt/pw-browsers/chromium";
const chrome =
  process.env.MW_CHROME_PATH ?? (existsSync(forPlaywright) ? forPlaywright : undefined);

const PORT = 1430;

export default defineConfig({
  testDir: "e2e",
  // The test of the installed app is started by itself, and its parts are tested by Vitest.
  testIgnore: "windows/**",
  outputDir: "node_modules/.e2e-results",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  workers: 2,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: "list",
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    viewport: { width: 1440, height: 900 },
    trace: "off",
    ...(chrome ? { launchOptions: { executablePath: chrome } } : { channel: "chrome" }),
  },
  webServer: {
    command:
      "pnpm exec vite build --config e2e/vite.config.ts --logLevel warn && " +
      `pnpm exec vite preview --config e2e/vite.config.ts --host 127.0.0.1 --port ${PORT} --strictPort`,
    port: PORT,
    reuseExistingServer: false,
  },
});

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // No test takes a second on a computer with little to do. This is for one that is many
    // times slower.
    testTimeout: 60_000,
  },
});

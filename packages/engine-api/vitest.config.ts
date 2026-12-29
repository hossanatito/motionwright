import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // How many broken engines conformance-catches.test.ts runs at once. Some spend seconds waiting
    // for a cancel, but the tests in the other files need the processor too.
    maxConcurrency: 3,
  },
});

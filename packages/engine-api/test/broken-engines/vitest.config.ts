import { defineConfig } from "vitest/config";

// Run only by ../conformance-catches.test.ts, which expects these suites to fail.
export default defineConfig({ test: { include: ["*.suite.ts"] } });

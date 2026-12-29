import { vi } from "vitest";

/** How long a test waits for something that has to come, on a computer that is very slow. */
export const TEST_PATIENCE = 30_000;

/** Tries again until nothing is wrong any more. Vitest's own `waitFor` gives up after a second. */
export const eventually = <Result>(check: () => Result) => vi.waitFor(check, TEST_PATIENCE);

import { afterEach, describe, expect, it, vi } from "vitest";

import { doTask } from "./find-cause.ts";
import type { Host } from "./host.ts";

describe("the first look at the decoder", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("gives up in time when something in it never answers, and can be tried again", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("document", { hidden: false });
    vi.stubGlobal("window", globalThis);
    const asked = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal("fetch", asked);
    for (const time of [1, 2]) {
      const result = doTask({ materialAddress: "http://material/" } as Host, {} as HTMLElement, { do: "check" }, () => {}).then(
        () => "done",
        (error) => String(error),
      );
      await vi.advanceTimersByTimeAsync(90_000);
      expect(await Promise.race([result, "still waiting"])).toMatch(/took too long to find out how this computer decodes/);
      expect(asked).toHaveBeenCalledTimes(time);
    }
  });
});

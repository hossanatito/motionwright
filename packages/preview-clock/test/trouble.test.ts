// What the preview does when something goes wrong, in a real Chrome.
import { describe, expect, test, vi } from "vitest";
import { stripAt } from "./material.ts";
import type { Look } from "./page.ts";
import { isAt, look, useScene } from "./scene.ts";

// A busy computer takes its time to start Chrome, and to load a video anew.
vi.setConfig({ testTimeout: 120_000 });

const { openAll } = useScene();

const strip = stripAt(look, 0);
/** Far more than a slow computer is behind, and far less than the file's first frame would be. */
const NEAR = 20;

describe("a video that comes in the place of another", () => {
  /** Every file comes late, so that whatever is shown too early is there to be seen. */
  const slow = {
    before: (path: string) =>
      path.endsWith(".mp4") ? new Promise<void>((done) => setTimeout(done, 200)) : undefined,
  };
  const isNear = ({ clock, seen }: Look) => seen !== null && Math.abs(seen - clock) <= NEAR;

  test("is seen only when it is where the clock is, and the last picture stays till then", async () => {
    const { run, until } = await openAll({ hasMusic: false }, slow);
    await until("the first frame", isAt, 0, "field.mp4");
    await run((preview) => preview.stage.play());
    await until("a frame further on", (preview) => (preview.shown()["field.mp4"] ?? 0) > 20);
    await run((preview) => preview.hold("field.mp4", Number.POSITIVE_INFINITY));
    const looks = await run(
      (preview, strip) =>
        preview.lookAt("field.mp4", strip, ({ clock, seen, made }) => {
          return made > 1 && seen !== null && seen > 100 && clock - seen < 20;
        }),
      strip,
    );
    const renewed = looks.filter(({ made }) => made > 1);
    const kept = looks.find(({ made }) => made > 1)?.seen ?? null;
    expect(kept).toBeGreaterThan(20);
    expect(renewed.filter((one) => one.seen !== kept && !isNear(one))).toEqual([]);
    expect(looks.at(-1)).toSatisfy(isNear);
  });

  test("shows nothing before that if there was no picture yet", async () => {
    const { run, until } = await openAll({ hasMusic: false }, slow);
    await until("the first frame", isAt, 0, "field.mp4");
    await run((preview) => {
      const whole = structuredClone(preview.state);
      const without = structuredClone(preview.state);
      for (const track of without.project.tracks.slice(0, 1)) track.clips = [];
      preview.set(without);
      preview.stage.seek(60);
      preview.stage.play();
      // The user takes the deletion back while it plays.
      setTimeout(() => preview.set(whole), 500);
    });
    const looks = await run(
      (preview, strip) =>
        preview.lookAt("field.mp4", strip, ({ clock, seen }) => {
          return seen !== null && seen > 60 && clock - seen < 20;
        }),
      strip,
    );
    expect(looks.filter((one) => one.seen !== null && !isNear(one))).toEqual([]);
    expect(looks.at(-1)).toSatisfy(isNear);
  });
});

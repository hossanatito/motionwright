import { describe, expect, it } from "vitest";

import { type CauseReport, type CauseRun, type Kind, KINDS, causeRows, causeText, conclude, makeOrder, minutesLeft, softwareShown } from "./cause.ts";
import type { Machine } from "./report.ts";

const machine: Machine = { cpu: "Test CPU", gpu: "Test GPU", memoryGb: 16, os: "Windows 11", webview: "159", soundOutput: true, soundMuted: true, onBattery: false };
const hardware = { name: "D3D11VideoDecoder", hardware: true, earlier: [], errors: [] };
const software = { name: "FFmpegVideoDecoder", hardware: false, earlier: [], errors: [] };
const flowing = { decodedPerSecond: 29.9, longestDecodeMs: 12 };

function run(kind: Kind, outcome: CauseRun["outcome"] = "clean", more: Partial<CauseRun> = {}): CauseRun {
  const frozen = outcome === "frozen";
  return {
    kind,
    round: 1,
    startedAt: "2026-12-29T14:00:00.000Z",
    outcome,
    problem: null,
    footage: { frozen, frozeAtSecond: frozen ? 39.4 : null, stops: [], stopCount: 0, watchedSeconds: 60, refreshesPerSecond: 60, before: flowing, during: frozen ? { decodedPerSecond: 2.8, longestDecodeMs: 4100 } : null },
    decoder: kind === "live-software" ? software : hardware,
    events: [],
    ...more,
  };
}
const many = (kind: Kind, clean: number, frozen: number) => [...Array.from({ length: clean }, () => run(kind)), ...Array.from({ length: frozen }, () => run(kind, "frozen"))];

const report = (runs: CauseRun[], more: Partial<CauseReport> = {}): CauseReport => ({
  version: 1,
  build: "abc",
  startedAt: "2026-12-29T14:00:00.000Z",
  machine,
  refreshHz: 60,
  keptAwake: true,
  rounds: 5,
  seconds: 60,
  checks: { now: { argument: false, powerEfficient: true, decoder: hardware, decodeMs: 4 }, software: { argument: true, powerEfficient: false, decoder: software, decodeMs: 9 } },
  runs,
  stopped: null,
  ...more,
});
const verdict = (live: [number, number], liveSoftware: [number, number], rendered: [number, number], more: Partial<CauseReport> = {}) =>
  conclude(report([...many("live", ...live), ...many("live-software", ...liveSoftware), ...many("rendered", ...rendered)], more)).join(" ");

describe("makeOrder", () => {
  it("plays every kind once a round, and changes who goes first and who follows whom", () => {
    const order = makeOrder(5);
    expect(order).toHaveLength(15);
    for (let round = 0; round < 5; round++) expect([...order.slice(round * 3, round * 3 + 3)].map(({ kind }) => kind).sort()).toEqual([...KINDS].sort());
    expect(new Set(order.filter((_, index) => index % 3 === 0).map(({ kind }) => kind)).size).toBe(3);
    expect(new Set([0, 1, 2, 3, 4].map((round) => order.slice(round * 3, round * 3 + 3).map(({ kind }) => kind).join())).size).toBe(5);
    expect(makeOrder(1).map(({ round }) => round)).toEqual([1, 1, 1]);
  });
});

describe("minutesLeft", () => {
  it("says about seventeen minutes for the whole", () => {
    expect(minutesLeft(15, 60)).toBe(17);
    expect(minutesLeft(1, 60)).toBe(1);
    expect(minutesLeft(1, 60, 50)).toBe(1);
  });
});

describe("softwareShown", () => {
  it("wants both the argument in the browser's own process and a decoder that is not the computer's own", () => {
    const check = { argument: true, powerEfficient: false, decoder: software, decodeMs: null };
    expect(softwareShown(check)).toBe(true);
    expect(softwareShown({ ...check, argument: false })).toBe(false);
    expect(softwareShown({ ...check, argument: null })).toBe(false);
    expect(softwareShown({ ...check, decoder: null })).toBe(false);
    expect(softwareShown({ ...check, decoder: hardware })).toBe(false);
    expect(softwareShown({ ...check, decoder: { ...software, hardware: null } })).toBe(false);
    // A player that began in hardware was not decoded in software all along.
    expect(softwareShown({ ...check, decoder: { ...software, earlier: ["D3D11VideoDecoder"] } })).toBe(false);
  });
});

describe("conclude", () => {
  it("points to the chip's decoder when only the runs with it froze", () => {
    const text = verdict([3, 2], [5, 0], [3, 2]);
    expect(text).toMatch(/points to the graphics chip's video decoder/);
    expect(text).not.toMatch(/proves|proven/);
    expect(text).toMatch(/not a proof/);
    expect(text).toMatch(/with live graphics and with rendered ones/);
  });

  it("adds the live graphics when rendered ones stayed clean", () => {
    const text = verdict([3, 2], [5, 0], [5, 0]);
    expect(text).toMatch(/points to the graphics chip's video decoder/);
    expect(text).toMatch(/points to the live graphics playing a part/);
  });

  it("points to the live graphics and not to the decoder when both decoders froze beside them", () => {
    const text = verdict([3, 2], [2, 3], [5, 0]);
    expect(text).toMatch(/froze with either decoder/);
    expect(text).toMatch(/points to the live graphics/);
    expect(text).not.toMatch(/points to the graphics chip's/);
  });

  it("points to nothing on four clean runs, or on one freeze", () => {
    for (const text of [verdict([3, 2], [4, 0], [4, 0]), verdict([4, 1], [5, 0], [5, 0]), verdict([4, 1], [4, 1], [5, 0])]) {
      expect(text).not.toMatch(/points to/);
      expect(text).toMatch(/too few/);
    }
  });

  it("says that a session without a freeze could not tell", () => {
    const text = verdict([5, 0], [5, 0], [5, 0]);
    expect(text).toMatch(/could not tell/);
    expect(text).not.toMatch(/points to/);
  });

  it("does not count runs that could not be used", () => {
    const runs = [...many("live", 3, 2), ...many("live-software", 4, 0), run("live-software", "unusable", { problem: "The window was covered." })];
    expect(conclude(report(runs)).join(" ")).not.toMatch(/points to/);
  });

  it("compares no decoders when the footage was decoded in software anyway, or when that is not known", () => {
    for (const decoder of [software, null]) {
      const checks = { ...report([]).checks!, now: { argument: false, powerEfficient: false, decoder, decodeMs: 4 } };
      const text = verdict([3, 2], [5, 0], [5, 0], { checks });
      expect(text).not.toMatch(/points to the graphics chip's/);
      expect(text).toMatch(/cannot tell the two decoders apart/);
    }
  });

  it("points the other way when only software decoding froze", () => {
    expect(verdict([5, 0], [3, 2], [5, 0])).toMatch(/points to software decoding/);
  });

  it("does not count software runs as the chip's when the browser gave that up on the way", () => {
    const [live, rendered] = (["live", "rendered"] as const).map((kind) => [...many(kind, 0, 2), ...Array.from({ length: 3 }, () => run(kind, "clean", { decoder: software }))]) as [CauseRun[], CauseRun[]];
    const text = conclude(report([...live, ...many("live-software", 5, 0), ...rendered])).join(" ");
    expect(text).not.toMatch(/points to/);
    expect(text).toMatch(/did not use the same decoder in all/);
    // Nor may that make rendered graphics look better.
    const clean = Array.from({ length: 5 }, () => run("rendered", "clean", { decoder: software }));
    expect(conclude(report([...many("live", 3, 2), ...many("live-software", 2, 3), ...clean])).join(" ")).not.toMatch(/points to/);
    // One that changed during its freeze did begin with the chip's.
    const changed = run("live", "frozen", { decoder: { ...software, earlier: ["D3D11VideoDecoder"] } });
    expect(conclude(report([...many("live", 3, 1), changed, ...many("live-software", 5, 0), ...many("rendered", 5, 0)])).join(" ")).toMatch(/points to the graphics chip's/);
  });

  it("says why it stopped early", () => {
    expect(conclude(report([], { stopped: "Software decoding could not be switched on." })).join(" ")).toMatch(/Software decoding could not be switched on/);
  });
});

describe("causeText", () => {
  it("opens with the table, and then has a line for each run", () => {
    const runs = [run("live", "frozen"), run("live-software"), run("rendered", "unusable", { problem: "The window was covered.", footage: null })];
    const text = causeText(report(runs));
    const lines = text.split("\n");
    expect(lines.slice(0, 5).join("\n")).toMatch(/Kind.*Runs.*Froze.*When/);
    expect(causeRows(report(runs))).toEqual([
      ["Live graphics, decoder as now", "1", "1", "39.4 s"],
      ["Live graphics, software decoding", "1", "0", ""],
      ["Rendered graphics, decoder as now", "0 (and 1 not usable)", "0", ""],
    ]);
    expect(text).toMatch(/Run 1, live graphics, decoder as now \(D3D11VideoDecoder, the graphics chip\): froze at 39\.4 s\. Decoded pictures a second: 29\.9 before, 2\.8 during\. Longest decode: 12 ms before, 4100 ms during\./);
    expect(text).toMatch(/Run 2, live graphics, software decoding \(FFmpegVideoDecoder, software\): no stop\. Decoded pictures a second: 29\.9\. Longest decode: 12 ms\./);
    expect(text).toMatch(/Run 3, .*not usable: The window was covered\./);
    expect(JSON.parse(text.slice(text.lastIndexOf("\n{") + 1))).toMatchObject({ version: 1, runs: [{ kind: "live" }, {}, {}] });
  });

  it("says when nothing kept the computer awake", () => {
    expect(causeText(report([run("live")], { keptAwake: false }))).toMatch(/could not be kept awake/);
    expect(causeText(report([run("live")]))).not.toMatch(/kept awake/);
  });

  it("lists short stops", () => {
    const stopped = run("live", "stopped", { footage: { ...run("live").footage!, stops: [{ second: 5, ms: 520 }], stopCount: 1, during: { decodedPerSecond: 0, longestDecodeMs: null } } });
    expect(causeText(report([stopped]))).toMatch(/1 short stop, the longest 520 ms, at 5 s\..*Longest decode: 12 ms before, none came during\./);
  });

  it("stays under 40 KB however much was logged, and keeps every run", () => {
    const event = { ms: 12345, clock: 1234, what: "jump asked, to 41.09, no new frames ü", currentTime: 12.345, shown: 1234, ready: 2, buffered: [0, 60] as [number, number], decoded: 1234, dropped: 12 };
    const full = report(Array.from({ length: 15 }, (_, index) => run(KINDS[index % 3]!, "frozen", { events: Array(60).fill(event) })));
    const text = causeText(full);
    expect(new TextEncoder().encode(text).length).toBeLessThan(40_000);
    const kept = JSON.parse(text.slice(text.lastIndexOf("\n{") + 1));
    expect(kept.runs).toHaveLength(15);
    expect(kept.runs[14].events.length).toBeGreaterThan(5);
    expect(full.runs[0]!.events).toHaveLength(60);
  });

  it("names no file of the user", () => {
    expect(causeText(report([run("live", "unusable", { problem: "It broke at C:\\Users\\someone\\x", footage: null })]))).not.toMatch(/someone/);
  });
});

import { describe, expect, it } from "vitest";

import type { FootageAccount } from "./footage-watch.ts";
import { type CauseReport, type CauseRun, type Kind, KINDS, causeRows, causeText, conclude, judgeRun, makeOrder, minutesLeft, softwareShown } from "./cause.ts";
import type { Machine } from "./report.ts";

const machine: Machine = { cpu: "Test CPU", gpu: "Test GPU", memoryGb: 16, os: "Windows 11", webview: "159", soundOutput: true, soundMuted: true, onBattery: false };
const hardware = { name: "D3D11VideoDecoder", hardware: true, earlier: [], errors: [] };
const software = { name: "FFmpegVideoDecoder", hardware: false, earlier: [], errors: [] };
const flowing = { decodedPerSecond: 29.9, longestDecodeMs: 12 };
const playedWell: FootageAccount = {
  frozen: false,
  frozeAtSecond: null,
  stops: [],
  stopCount: 0,
  longStops: 0,
  longestStopMs: 0,
  watchedSeconds: 59.7,
  refreshesPerSecond: 60,
  longestGapMs: 17,
  decodedPerSecond: 29.9,
  before: flowing,
  during: null,
};
const during = { decodedPerSecond: 2.8, longestDecodeMs: 4100 };
const froze: FootageAccount = { ...playedWell, frozen: true, frozeAtSecond: 39.4, stops: [{ second: 39.4, ms: 3010 }], stopCount: 1, longStops: 1, longestStopMs: 3010, watchedSeconds: 42.4, decodedPerSecond: 28, during };
const stopped: FootageAccount = { ...playedWell, stops: [{ second: 20, ms: 2800 }], stopCount: 1, longStops: 1, longestStopMs: 2800, decodedPerSecond: 28.5, during };

function run(kind: Kind, outcome: CauseRun["outcome"] = "clean", more: Partial<CauseRun> = {}): CauseRun {
  return {
    kind,
    round: 1,
    startedAt: "2026-12-29T14:00:00.000Z",
    outcome,
    problem: null,
    footage: { clean: playedWell, stopped, frozen: froze, unusable: playedWell }[outcome],
    decoder: kind === "live-software" ? software : hardware,
    events: [],
    ...more,
  };
}
const times = (count: number, make: () => CauseRun) => Array.from({ length: count }, make);
const many = (kind: Kind, clean: number, frozen: number, long = 0) => [...times(clean, () => run(kind)), ...times(frozen, () => run(kind, "frozen")), ...times(long, () => run(kind, "stopped"))];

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
type Counts = [clean: number, frozen: number, long?: number];
const verdict = (live: Counts, liveSoftware: Counts, rendered: Counts, more: Partial<CauseReport> = {}) =>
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

describe("judgeRun", () => {
  const judge = (more: Partial<Parameters<typeof judgeRun>[0]>) => {
    const facts = { kind: "live" as Kind, seconds: 60, footage: playedWell, decoder: hardware, windowTrouble: false, graphicsProblem: null, error: null, footageNeverStarted: false };
    return judgeRun({ ...facts, ...more });
  };

  it("tells clean, stopped and frozen runs apart", () => {
    expect(judge({})).toMatchObject({ outcome: "clean", problem: null });
    expect(judge({ footage: stopped })).toMatchObject({ outcome: "stopped", problem: null });
    expect(judge({ footage: froze })).toMatchObject({ outcome: "frozen", problem: null });
    const short = { ...playedWell, stops: [{ second: 5, ms: 240 }], stopCount: 1, longestStopMs: 240 };
    expect(judge({ footage: short })).toMatchObject({ outcome: "clean", footage: short });
  });

  it("has no use for a run whose window was not drawn for more than a second, whatever the footage did", () => {
    for (const footage of [playedWell, froze]) {
      const { outcome, problem } = judge({ footage: { ...footage, longestGapMs: 4200 } });
      expect(outcome).toBe("unusable");
      expect(problem).toMatch(/not drawn for 4\.2 seconds.*slept.*covered/);
    }
    expect(judge({ footage: { ...playedWell, longestGapMs: 1000 } }).outcome).toBe("clean");
    expect(judge({ footage: froze, windowTrouble: true })).toMatchObject({ outcome: "unusable" });
  });

  it("has no use for a run that was neither frozen nor watched to its end", () => {
    const early = judge({ footage: { ...playedWell, watchedSeconds: 31 } });
    expect(early.outcome).toBe("unusable");
    expect(early.problem).toMatch(/after 31 of 60 seconds/);
    expect(judge({ footage: { ...stopped, watchedSeconds: 31 } }).outcome).toBe("unusable");
    expect(judge({ footage: { ...playedWell, watchedSeconds: 5.6 }, seconds: 6 }).outcome).toBe("clean");
    expect(judge({ error: "It got stuck." })).toMatchObject({ outcome: "unusable", problem: "It got stuck." });
  });

  it("calls it frozen at the start only when it was the footage that did not start", () => {
    const nothing = { ...playedWell, watchedSeconds: 0 };
    const error = "a video did not start playing.";
    expect(judge({ footage: nothing, error, footageNeverStarted: true })).toMatchObject({ outcome: "frozen", problem: null, footage: { frozen: true, frozeAtSecond: 0 } });
    expect(judge({ footage: nothing, error })).toMatchObject({ outcome: "unusable", problem: error });
    expect(judge({ footage: nothing, error, footageNeverStarted: true, graphicsProblem: "the Remotion page broke." })).toMatchObject({ outcome: "unusable", problem: "the Remotion page broke." });
    expect(judge({ footage: froze, graphicsProblem: "the Remotion page broke." }).outcome).toBe("unusable");
  });

  it("does not count a software run that used the chip, and keeps one whose decoder is not known", () => {
    expect(judge({ kind: "live-software", decoder: hardware }).outcome).toBe("unusable");
    expect(judge({ kind: "live-software", decoder: { ...software, earlier: ["D3D11VideoDecoder"] } }).outcome).toBe("unusable");
    expect(judge({ kind: "live-software", decoder: software }).outcome).toBe("clean");
    expect(judge({ kind: "live-software", decoder: null }).outcome).toBe("clean");
    expect(judge({ kind: "live-software", decoder: { ...software, hardware: null } }).outcome).toBe("clean");
  });
});

describe("conclude", () => {
  const ONCE_MORE = /not enough to say.*run it once more/;

  it("points to decoding on the chip when nearly all runs with it had trouble and none without", () => {
    const text = verdict([1, 4], [5, 0], [1, 4]);
    expect(text).toMatch(/4 of 5 .*beside 0 of 5/);
    expect(text).toMatch(/points to decoding on the graphics chip/);
    expect(text).toMatch(/does not mean that the chip is at fault/);
    expect(text).toMatch(/not a proof/);
    expect(text).not.toMatch(/proves|proven|points to the live graphics/);
    expect(text).toMatch(/With live graphics and with rendered ones.*4 of 5 beside 4 of 5/);
  });

  it("counts long stops like freezes", () => {
    const text = verdict([0, 0, 5], [5, 0], [5, 0]);
    expect(text).not.toMatch(/never/);
    expect(text).toMatch(/froze in 0 of 15 runs.*half a second or longer in 5 more/);
    expect(text).toMatch(/points to decoding on the graphics chip/);
    expect(verdict([0, 2, 3], [5, 0], [5, 0])).toMatch(/5 of 5 .*beside 0 of 5/);
    // Long stops of the other kind keep it from being clean.
    expect(verdict([0, 5], [4, 0, 1], [4, 0, 1])).not.toMatch(/points to/);
  });

  it("points to the live graphics when rendered ones stayed clean, and not to the decoder when both had trouble", () => {
    const text = verdict([0, 5], [1, 4], [5, 0]);
    expect(text).toMatch(/points to the live graphics playing a part/);
    expect(text).not.toMatch(/points to decoding/);
    expect(text).toMatch(/5 of 5 beside 4 of 5/);
  });

  it("says may be, and asks for another session, when fewer had trouble", () => {
    for (const live of [[2, 3], [3, 2], [4, 1], [4, 0, 1]] as Counts[]) {
      const text = verdict(live, [5, 0], [5, 0]);
      expect(text).toMatch(new RegExp(`${5 - live[0]} of 5 .*beside 0 of 5`));
      expect(text).toMatch(/may be/);
      expect(text).toMatch(ONCE_MORE);
      expect(text).not.toMatch(/points to/);
    }
  });

  it("does not hide trouble of the kind that had less", () => {
    const text = verdict([0, 5], [4, 1], [4, 1]);
    expect(text).toMatch(/5 of 5 beside 1 of 5/);
    expect(text).not.toMatch(/points to|may be/);
    expect(text).toMatch(/run it once more/);
  });

  it("compares four usable runs, and not three", () => {
    const four = verdict([0, 4], [4, 0], [4, 0]);
    expect(four).toMatch(/4 of 4 .*beside 0 of 4/);
    expect(four).toMatch(/points to decoding on the graphics chip/);
    expect(verdict([1, 3], [4, 0], [4, 0])).toMatch(/may be/);
    const three = verdict([0, 5], [3, 0], [5, 0]);
    expect(three).toMatch(/0 of 3/);
    expect(three).toMatch(/too few/);
    expect(three).not.toMatch(/points to decoding/);
    expect(three).toMatch(/run it once more/);
  });

  it("says that a session without trouble could not tell", () => {
    const text = verdict([5, 0], [5, 0], [5, 0]);
    expect(text).toMatch(/could not tell/);
    expect(text).toMatch(/run it once more/);
    expect(text).not.toMatch(/points to|may be/);
  });

  it("does not count runs that could not be used", () => {
    const runs = [...many("live", 0, 5), ...many("live-software", 3, 0), run("live-software", "unusable", { problem: "The window was covered." })];
    expect(conclude(report(runs)).join(" ")).not.toMatch(/points to/);
  });

  it("compares no decoders when the footage was decoded in software anyway", () => {
    const text = conclude(report([...times(5, () => run("live", "frozen", { decoder: software })), ...many("live-software", 5, 0), ...times(5, () => run("rendered", "clean", { decoder: software }))])).join(" ");
    expect(text).not.toMatch(/decoding on the graphics chip/);
    expect(text).toMatch(/cannot tell the two decoders apart/);
    expect(text).toMatch(/points to the live graphics/);
  });

  it("leaves out only the runs whose decoder is not known, and says so", () => {
    const unnamed = run("live", "frozen", { decoder: null });
    const text = conclude(report([...many("live", 0, 4), unnamed, ...many("live-software", 5, 0), ...many("rendered", 5, 0)])).join(" ");
    expect(text).toMatch(/4 of 4 .*beside 0 of 5/);
    expect(text).toMatch(/points to decoding on the graphics chip/);
    expect(text).toMatch(/1 run is left out.*not known/);
    expect(text).not.toMatch(/did not use the same decoder|cannot tell the two/);
    // The table still has it.
    expect(text).toMatch(/froze in 5 of 15 runs/);
    const software = conclude(report([...many("live", 0, 5), ...times(5, () => run("live-software", "clean", { decoder: null })), ...many("rendered", 5, 0)])).join(" ");
    expect(software).toMatch(/5 runs are left out/);
    expect(software).not.toMatch(/points to decoding/);
  });

  it("points the other way when only software decoding had trouble", () => {
    expect(verdict([5, 0], [0, 5], [5, 0])).toMatch(/0 of 5 beside 5 of 5/);
    expect(verdict([5, 0], [0, 5], [5, 0])).toMatch(/points to decoding in software/);
  });

  it("does not count software runs as the chip's when the browser gave that up on the way", () => {
    const mixed = (kind: Kind) => [...many(kind, 0, 4), run(kind, "clean", { decoder: software })];
    const text = conclude(report([...mixed("live"), ...many("live-software", 5, 0), ...mixed("rendered")])).join(" ");
    expect(text).not.toMatch(/points to/);
    expect(text).toMatch(/did not use the same decoder in all/);
    // Nor may that make rendered graphics look better.
    const clean = times(5, () => run("rendered", "clean", { decoder: software }));
    expect(conclude(report([...many("live", 0, 5), ...many("live-software", 0, 5), ...clean])).join(" ")).not.toMatch(/points to/);
    // One that changed during its freeze did begin with the chip's.
    const changed = run("live", "frozen", { decoder: { ...software, earlier: ["D3D11VideoDecoder"] } });
    expect(conclude(report([...many("live", 1, 3), changed, ...many("live-software", 5, 0), ...many("rendered", 5, 0)])).join(" ")).toMatch(/points to decoding on the graphics chip/);
  });

  it("says why it stopped early", () => {
    expect(conclude(report([], { stopped: "Software decoding could not be switched on." })).join(" ")).toMatch(/Software decoding could not be switched on/);
  });
});

describe("causeText", () => {
  it("opens with the table, and then has a line for each run", () => {
    const runs = [run("live", "frozen"), run("live", "stopped"), run("live-software"), run("rendered", "unusable", { problem: "The window was covered.", footage: null })];
    const text = causeText(report(runs));
    expect(text.split("\n")[0]).toMatch(/^Kind +Runs +Froze +Long stops +Longest stop +Decoded a second$/);
    expect(causeRows(report(runs))).toEqual([
      // Both runs together, and each by how long it was watched.
      ["Live graphics, decoder as now", "2", "1 (at 39.4 s)", "1", "3010 ms", "28.3"],
      ["Live graphics, software decoding", "1", "0", "0", "none", "29.9"],
      ["Rendered graphics, decoder as now", "0 (and 1 not usable)", "0", "0", "none", "not known"],
    ]);
    expect(text).toMatch(/A long stop lasts half a second or longer/);
    expect(text).toMatch(/Run 1, live graphics, decoder as now \(D3D11VideoDecoder, the graphics chip\): froze at 39\.4 s\. Decoded pictures a second: 29\.9 before, 2\.8 during\. Longest decode: 12 ms before, 4100 ms during\./);
    expect(text).toMatch(/Run 2, .*: 1 stop, the longest 2800 ms, at 20 s\./);
    expect(text).toMatch(/Run 3, live graphics, software decoding \(FFmpegVideoDecoder, software\): no stop\. Decoded pictures a second: 29\.9\. Longest decode: 12 ms\./);
    expect(text).toMatch(/Run 4, .*not usable: The window was covered\./);
    expect(JSON.parse(text.slice(text.lastIndexOf("\n{") + 1))).toMatchObject({ version: 1, runs: [{ kind: "live" }, {}, {}, {}] });
  });

  it("says when nothing kept the computer awake", () => {
    expect(causeText(report([run("live")], { keptAwake: false }))).toMatch(/could not be kept awake/);
    expect(causeText(report([run("live")]))).not.toMatch(/kept awake/);
  });

  it("lists short stops, and names the longest even when it is not on the list", () => {
    const footage = { ...playedWell, stops: [{ second: 5, ms: 220 }], stopCount: 12, longestStopMs: 480, during: { decodedPerSecond: 0, longestDecodeMs: null } };
    expect(causeText(report([run("live", "clean", { footage })]))).toMatch(/12 stops, the longest 480 ms, first at 5 s\..*Longest decode: 12 ms before, none came during\./);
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

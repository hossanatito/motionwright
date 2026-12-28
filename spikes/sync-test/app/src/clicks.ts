// Checks that the test's sound had a click at each whole second of the clip.

/**
 * The tap finds a click to the sample, so a right one is off by well under a millisecond.
 * Five leave room for resampling, and are still far less than the 33 of one frame.
 */
const TOLERANCE_SECONDS = 0.005;

export interface SoundClicks {
  expected: number;
  heard: number;
  worstOffMs: number;
}

/** `clicks` are the seconds of the clip at which one was heard. The sound was followed from second `from` to `to`. */
export function checkClicks(clicks: number[], from: number, to: number): SoundClicks & { problems: string[] } {
  const missing = new Set<number>();
  for (let second = Math.ceil(from); second < to; second++) missing.add(second);
  const expected = missing.size;

  let worst = 0;
  let misplaced = 0;
  for (const click of clicks) {
    const off = Math.abs(click - Math.round(click));
    worst = Math.max(worst, off);
    if (off <= TOLERANCE_SECONDS) missing.delete(Math.round(click));
    else misplaced++;
  }

  const problems: string[] = [];
  if (missing.size > 0) {
    problems.push(`the sound: ${missing.size} of its ${expected} clicks ${missing.size === 1 ? "was" : "were"} missing, first at second ${Math.min(...missing)}.`);
  }
  if (misplaced > 0) {
    problems.push(`the sound: ${misplaced} ${misplaced === 1 ? "click" : "clicks"} came at the wrong time, by up to ${Math.round(worst * 1000)} ms.`);
  }
  return { expected, heard: expected - missing.size, worstOffMs: Math.round(worst * 10_000) / 10, problems };
}

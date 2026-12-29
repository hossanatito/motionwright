import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { type EngineContext, RenderCancelled } from "@motionwright/engine-api";

/** A piece of work that uses other programs. */
export interface Job {
  /** For its temporary files, Chrome's profile among them. Deleted when the job ends. */
  folder: string;
  /** Aborted on a cancel, and when the work is over. Ends the job's programs. */
  signal: AbortSignal;
  /** Settles as each program ends. */
  programs: Promise<unknown>[];
}

/**
 * How long a job waits for things to stop, in milliseconds from the cancel. One clock serves them
 * all, so that a slow stop at each step cannot add up to the 5 seconds an engine has.
 */
const LIMITS = { programs: 2000, folder: 2500, output: 3000 };

/**
 * Does some work, then ends its programs and deletes its folder, and its output if it did not
 * finish. Whatever has not stopped or been deleted in time is logged and left.
 */
export async function runJob<T>(
  ctx: EngineContext,
  { signal, output }: { signal?: AbortSignal; output?: string },
  work: (job: Job) => Promise<T>,
): Promise<T> {
  if (signal) throwIfCancelled(signal);
  const folder = await mkdtemp(join(ctx.workDir, "job-"));
  const stop = new AbortController();
  const programs: Promise<unknown>[] = [];
  let stoppedAt = 0;
  const stopAll = () => {
    if (stop.signal.aborted) return;
    stoppedAt = performance.now();
    stop.abort();
  };
  const timeLeft = (limit: number) => stoppedAt + limit - performance.now();

  let workEnded = false;
  /** Ends the wait for work that carries on after it has been stopped. */
  const stuck = new Promise<never>((_, reject) => {
    stop.signal.addEventListener("abort", async () => {
      await wait(LIMITS.programs);
      if (!workEnded) {
        // Said here because a Chrome that is still starting is not among `programs` yet.
        ctx.log("The work had not stopped in time, so a program or a file may be left behind");
      }
      reject(new Error("The work did not stop when it was told to"));
    });
  });
  const clearUp = async () => {
    stopAll();
    const inTime = await Promise.race([
      Promise.all(programs).then(() => true),
      wait(timeLeft(LIMITS.programs)).then(() => false),
    ]);
    if (!inTime) {
      const took = Math.round(performance.now() - stoppedAt);
      ctx.log(`Programs had not ended ${took} ms after being stopped`);
    }
    await remove(ctx, folder, timeLeft(LIMITS.folder));
  };

  signal?.addEventListener("abort", stopAll);
  if (signal?.aborted) stopAll();
  try {
    const working = work({ folder, signal: stop.signal, programs }).finally(() => {
      workEnded = true;
    });
    const result = await Promise.race([working, stuck]).finally(clearUp);
    if (signal) throwIfCancelled(signal);
    return result;
  } catch (error) {
    if (output) await remove(ctx, output, timeLeft(LIMITS.output));
    // Being stopped makes Chrome and FFmpeg fail, but that is not why the work ended.
    if (signal) throwIfCancelled(signal);
    throw error;
  } finally {
    signal?.removeEventListener("abort", stopAll);
  }
}

/**
 * Deletes a file or folder. Windows can hold on to a file for a moment after the program using it
 * has ended. One that stays busy is left, so as not to hide how the work ended or hold it up.
 */
async function remove(ctx: EngineContext, path: string, milliseconds: number): Promise<void> {
  const deadline = performance.now() + milliseconds;
  let problem: unknown = "it took too long";
  const tryUntilDeleted = async () => {
    for (;;) {
      try {
        await rm(path, { recursive: true, force: true });
        return true;
      } catch (error) {
        problem = error;
        if (performance.now() > deadline) return false;
        await wait(50);
      }
    }
  };
  const deleted = await Promise.race([tryUntilDeleted(), wait(milliseconds).then(() => false)]);
  if (!deleted) ctx.log(`Could not delete ${path}: ${problem}`);
}

export function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new RenderCancelled();
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((done) => setTimeout(done, milliseconds));
}

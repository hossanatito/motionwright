import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { type EngineContext, RenderCancelled } from "@motionwright/engine-api";
import { inPlainWords } from "./problems.ts";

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
 * How long a job waits for each thing to stop, in milliseconds from when it was told to. One clock
 * serves them all, so that a slow stop at each step cannot add up to the 5 seconds an engine has.
 */
const AFTER_A_CANCEL = { programs: 2000, folder: 2500, output: 3000 };
/**
 * The same when nobody has cancelled. A virus scanner can hold on to files, and a disk that is busy
 * with other work can hold up everything, for most of a minute. The folder has less, as the next job
 * tries again to delete it.
 */
const OTHERWISE = { programs: 60_000, folder: 20_000, output: 70_000 };
type Step = keyof typeof OTHERWISE;

/**
 * Does some work, then ends its programs and deletes its folder, and its output if it did not
 * finish. Whatever has not stopped or been deleted in time is logged and left. After a cancel,
 * `RenderCancelled` says whether anything may still be running or using the output.
 */
export async function runJob<T>(
  ctx: EngineContext,
  { signal, output }: { signal?: AbortSignal; output?: string },
  work: (job: Job) => Promise<T>,
): Promise<T> {
  if (signal) throwIfCancelled(signal);
  retryLeftovers();
  const folder = await newFolder(ctx, "job-");
  const stop = new AbortController();
  const programs: Promise<unknown>[] = [];
  let toldAt = 0;
  let cancelledAt = 0;
  const stopAll = () => {
    if (stop.signal.aborted) return;
    toldAt = performance.now();
    stop.abort();
  };
  const cancel = () => {
    cancelledAt = performance.now();
    stopAll();
  };
  signal?.addEventListener("abort", cancel);
  if (signal?.aborted) cancel();

  /** Answers false if this does not end in time. A cancel leaves less time, from when it comes. */
  const endsInTime = (ending: Promise<unknown>, step: Step) => {
    let timer: NodeJS.Timeout | undefined;
    const watch = (done: (inTime: boolean) => void) => {
      clearTimeout(timer);
      const end = signal?.aborted ? cancelledAt + AFTER_A_CANCEL[step] : toldAt + OTHERWISE[step];
      timer = setTimeout(done, end - performance.now(), false);
    };
    let onCancel = () => {};
    return new Promise<boolean>((done) => {
      watch(done);
      onCancel = () => watch(done);
      signal?.addEventListener("abort", onCancel);
      ending.then(
        () => done(true),
        () => done(true),
      );
    }).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCancel);
    });
  };

  /** Tries until it is deleted. A file can stay busy for a moment after its program has ended. */
  const remove = async (path: string, step: Step) => {
    let problem = "it took too long";
    let givenUp = false;
    const deleting = async () => {
      while (!givenUp) {
        try {
          return await rm(path, { recursive: true, force: true });
        } catch (error) {
          problem = (error as NodeJS.ErrnoException).code ?? "it failed";
          await wait(50);
        }
      }
    };
    const deleted = await endsInTime(deleting(), step);
    givenUp = true;
    if (!deleted) ctx.log(`Could not delete ${path}: ${problem}`);
    return deleted;
  };

  let stopped = true;
  try {
    let outcome: { result: T } | { error: unknown } | undefined;
    const working = work({ folder, signal: stop.signal, programs }).then(
      (result) => {
        outcome = { result };
      },
      (error) => {
        outcome = { error };
      },
    );
    // The work may take as long as it likes until it is cancelled.
    const cancelled = new Promise<void>((done) => {
      if (stop.signal.aborted) done();
      else stop.signal.addEventListener("abort", () => done());
    });
    await Promise.race([working, cancelled]);
    if (!outcome && !(await endsInTime(working, "programs"))) {
      // Said here because a Chrome that is still starting is not among `programs` yet.
      ctx.log("The work had not stopped in time, so a program or a file may be left behind");
      stopped = false;
    }

    stopAll();
    if (!(await endsInTime(Promise.all(programs), "programs"))) {
      const took = Math.round(performance.now() - toldAt);
      ctx.log(`Programs had not ended ${took} ms after being stopped`);
      stopped = false;
    }
    if (!(await remove(folder, "folder"))) leftovers.add(folder);

    const finished = outcome && "result" in outcome && !signal?.aborted;
    if (output && !finished && !(await remove(output, "output"))) stopped = false;
    // Being stopped makes Chrome and FFmpeg fail, but that is not why the work ended.
    if (signal?.aborted || !outcome) throw new RenderCancelled({ stopped });
    if ("error" in outcome) throw inPlainWords(ctx, outcome.error);
    return outcome.result;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

/** Makes a folder in the app's folder for temporary files. */
export async function newFolder(ctx: EngineContext, start: string): Promise<string> {
  try {
    return await mkdtemp(join(ctx.workDir, start));
  } catch (error) {
    throw inPlainWords(ctx, error);
  }
}

/** Temporary folders that could not be deleted, because something was still using them. */
const leftovers = new Set<string>();

/** Tries once more to delete what earlier calls had to leave. Nothing waits for it. */
export function retryLeftovers(): void {
  for (const path of leftovers) {
    rm(path, { recursive: true, force: true }).then(
      () => leftovers.delete(path),
      () => {},
    );
  }
}

/** Deletes a temporary folder that no program uses, now or before a later call. */
export async function discard(path: string): Promise<void> {
  const patience = { maxRetries: 5, retryDelay: 100 };
  await rm(path, { recursive: true, force: true, ...patience }).catch(() => leftovers.add(path));
}

export function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new RenderCancelled();
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((done) => setTimeout(done, milliseconds));
}

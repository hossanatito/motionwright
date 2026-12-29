// What the user has done that is not in the project yet, from the first letter typed to the answer
// of the app, in one list and in the order in which it was done. Three things follow from it:
//
// - The project as the user sees it is the app's last answer with this list on top. Whatever the
//   window works out starts from there.
// - Undo takes back the last change in this list, and only then what the project has.
// - All is in the project when the list is empty.
import { withEdits } from "@motionwright/timeline-ui";
import type {
  App,
  ClipId,
  EditRequest,
  Graphic,
  Problem,
  ProjectState,
  SettingValue,
} from "./real-app.ts";
import { ANSWER_LIMIT } from "./watch-calls.ts";

/** How long the user has to pause before what they type or drag is sent. */
const QUIET = 400;
/** How long the user waits for something without being told what for. */
export const PATIENCE = 3000;
/** The app goes on closing after 3 seconds, so the window has to answer before that. */
export const CLOSING_PATIENCE = 2500;
/** Making a graphic can take long. It holds up what comes after it no longer than this. */
const SLOW_LIMIT = 3000;

/** What a change does, with graphics that the project does not have yet. */
export interface Work extends EditRequest {
  graphics?: Graphic[];
}

export type Make = (state: ProjectState) => EditRequest | undefined;

export interface Step {
  /**
   * Works out what it does to a project, or nothing if nothing would change. It is asked again
   * whenever something before it has changed.
   */
  work(state: ProjectState): Work | undefined;
  /** What has to be done before it can be sent, if anything has to. */
  prepare?(state: ProjectState): Promise<void> | undefined;
  /** Sends it, where it is no simple edit. `state` is the project as the app has it. */
  send?(state: ProjectState): Promise<ProjectState>;
  /** The app may take as long as it needs. */
  isSlow?: boolean;
  /** What is shown of it until it is there. */
  shows?: { making: Making } | { copyFor: ClipId };
}

/** A graphic that is being made, and the place that is kept for it. */
export interface Making {
  id: string;
  name: string;
  trackId: string;
  start: number;
  length: number;
}

/** An edit that is worked out once, from what the user sees when they ask for it. */
export function editStep(make: Make): Step {
  let made: { request: EditRequest | undefined } | undefined;
  return {
    work(state) {
      made ??= { request: make(state) };
      return made.request;
    },
  };
}

type History = { which: "undo" | "redo"; target?: Change };

class Change {
  phase: "typing" | "waiting" | "running" | "done" = "waiting";
  /** What it is called, once that is known. */
  label = "";
  /** Whether it changes anything, once that is known. */
  hasEffect: boolean | undefined;
  isPreparing = false;
  /** The app has it, so it can only be taken back by an undo of the app. */
  isSent = false;
  /** The user has taken it back. */
  isUnwanted = false;
  /** It has not been answered in time, so nothing waits for it any more. */
  isLate = false;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Whether it was made, once that is known. */
  readonly finished: Promise<boolean>;
  readonly finish: (isMade: boolean) => void;
  readonly done: Step | History;
  /** What is typed, and what it is for. */
  readonly typed: { key: string; value: SettingValue } | undefined;
  /** The messages that were there before it. If it is made, they have had their time. */
  readonly messages: readonly string[];

  constructor(done: Step | History, messages: readonly string[], typed?: Change["typed"]) {
    this.done = done;
    this.messages = messages;
    this.typed = typed;
    const { promise, resolve } = Promise.withResolvers<boolean>();
    this.finished = promise;
    this.finish = resolve;
  }

  get step(): Step | undefined {
    return "work" in this.done ? this.done : undefined;
  }

  get history(): History | undefined {
    return "which" in this.done ? this.done : undefined;
  }
}

/** What the window shows of all this. */
export interface Seen {
  open: ProjectState | undefined;
  answered: ProjectState | undefined;
  typed: Readonly<Record<string, SettingValue>>;
  making: readonly Making[];
  copying: readonly ClipId[];
  isWaiting: boolean;
}

export type Settled =
  | { state: "done" }
  | { state: "refused"; reason: string }
  /** `reason` says what is still waited for. */
  | { state: "late"; reason: string };

export interface Host {
  app: Pick<App, "applyEdit" | "undo" | "redo">;
  /** Something is shown differently now. */
  changed(): void;
  /** The app has answered with a new state of the project. */
  answered(state: ProjectState): void;
  /** The messages about changes that are on the screen. */
  messages(): readonly string[];
  /** A change was made, so these messages have had their time. */
  closeMessages(ids: readonly string[]): void;
  /** A change was refused. Answers with the sentence that the user reads. */
  refused(error: unknown): string;
  say(text: string): void;
  /** Lets other parts of the window send what they hold back. */
  letGo(): void;
}

export class Changes {
  readonly #host: Host;
  #list: Change[] = [];
  /** What can be done again, the last one first: by the app, or because it was never sent. */
  #again: ("app" | Change)[] = [];
  /** What was made while something before it is still not answered. */
  #made: Change[] = [];
  #answered: ProjectState | undefined;
  /** What the list is put on top of. It stays behind while an undo is on its way. */
  #base: ProjectState | undefined;
  #refusals: string[] = [];
  readonly #waitingForAll = new Set<() => void>();
  seen: Seen = {
    ...{ open: undefined, answered: undefined, typed: {}, making: [], copying: [] },
    isWaiting: false,
  };

  constructor(host: Host) {
    this.#host = host;
  }

  /** Takes a newer state of the project. */
  take(state: ProjectState) {
    this.#answered = keepSame(this.#answered, state);
    this.#update();
  }

  /** Forgets everything, because the project is no longer open. */
  clear() {
    for (const change of this.#list) {
      clearTimeout(change.timer);
      change.finish(false);
    }
    this.#list = [];
    this.#again = [];
    this.#made = [];
    this.#answered = undefined;
    this.#update();
  }

  // ---- Doing something ----

  /** Puts a change at the end. The answer says whether it was made. */
  add(step: Step): Promise<boolean> {
    this.letGo();
    this.#again = [];
    return this.#append(step);
  }

  #append(done: Step | History): Promise<boolean> {
    const change = new Change(done, this.#host.messages());
    this.#list.push(change);
    this.#update();
    this.#dropIfNothing(change);
    this.#go();
    return change.finished;
  }

  /**
   * Keeps what is typed or dragged, and sends it as one change after a moment of quiet. `key` names
   * what it is for. With `isHeld` it stays until `release`.
   */
  type(key: string, value: SettingValue, step: Step, isHeld: boolean) {
    const last = this.#list.at(-1);
    if (last?.phase === "typing" && last.typed?.key === key) {
      clearTimeout(last.timer);
      this.#list.pop();
    } else this.letGo();
    this.#again = [];
    const change = new Change(step, this.#host.messages(), { key, value });
    change.phase = "typing";
    if (!isHeld) change.timer = setTimeout(() => this.release(key), QUIET);
    this.#list.push(change);
    this.#update();
  }

  /** Sends what was typed or dragged now, for example because the user has left the field. */
  release(key?: string) {
    // Everything else sends it first, so it can only be the last.
    const last = this.#list.at(-1);
    if (last?.phase !== "typing" || (key !== undefined && last.typed?.key !== key)) return;
    clearTimeout(last.timer);
    last.phase = "waiting";
    this.#dropIfNothing(last);
    this.#update();
    this.#go();
  }

  /** Sends all that is held back, so that whatever comes next is worked out after it. */
  letGo() {
    this.#host.letGo();
    this.release();
  }

  // ---- Going back and on ----

  /** Takes back what the user did last, whichever way it is waiting. */
  async undo(): Promise<void> {
    this.#host.letGo();
    const typed = this.#list.at(-1);
    if (typed?.phase === "typing") {
      clearTimeout(typed.timer);
      typed.phase = "waiting";
      this.#dropIfNothing(typed);
    }
    const target = this.#newest();
    if (target && !target.isSent) {
      // The app knows nothing of it, so it only has to be forgotten.
      target.isUnwanted = true;
      this.#again.push(target);
      this.#remove(target);
      target.finish(false);
      this.#host.say(`Undone: ${target.label}`);
      this.#update();
      this.#go();
      return;
    }
    if (!target && !this.#answered?.undo && !this.#list.some(({ history }) => history)) return;
    this.#again.push("app");
    if (target) target.isUnwanted = true;
    await this.#append(target ? { which: "undo", target } : { which: "undo" });
  }

  async redo(): Promise<void> {
    this.letGo();
    const next = this.#again.pop() ?? "app";
    if (next === "app") {
      await this.#append({ which: "redo" });
    } else if (next.step && (await this.#append(next.step))) {
      this.#host.say(`Done again: ${next.label}`);
    }
  }

  /** The change that undo takes back, unless that is one that the project had before all these. */
  #newest(): Change | undefined {
    let undone = 0;
    for (const change of this.#list.toReversed()) {
      const { history } = change;
      if (!history) {
        if (!change.isUnwanted) return change;
      } else if (history.which === "undo") undone += history.target ? 0 : 1;
      else if (undone === 0) return undefined;
      else undone -= 1;
    }
    return undefined;
  }

  // ---- Waiting ----

  /**
   * Sends all that is held back, and waits until it is in the project, but not for long. If
   * something was refused in the meantime, that counts more than what is still to come.
   */
  async settle(limit = PATIENCE): Promise<Settled> {
    this.letGo();
    const before = this.#refusals.length;
    if (this.#pending.length > 0) {
      await new Promise<void>((resolve) => {
        const end = () => {
          clearTimeout(timer);
          this.#waitingForAll.delete(end);
          resolve();
        };
        const timer = setTimeout(end, limit);
        this.#waitingForAll.add(end);
      });
    }
    const reason = this.#refusals.slice(before).at(-1);
    if (reason !== undefined) return { state: "refused", reason };
    if (this.#pending.length === 0) return { state: "done" };
    return { state: "late", reason: this.#describe() };
  }

  get #pending() {
    return this.#list.filter(({ phase }) => phase !== "done");
  }

  /** What is still to come, in words. */
  #describe(): string {
    const names = this.#pending.map(({ label, history }) =>
      history ? (history.which === "undo" ? "Undo" : "Redo") : label,
    );
    const [first = "", second, ...others] = [...new Set(names)];
    let all = first;
    if (second) all += others.length > 0 ? `, ${second}` : ` and ${second}`;
    if (others.length > 0) all += ` and ${others.length} more`;
    return `MotionWright is still working on this: ${all}.`;
  }

  // ---- One after the other ----

  /** Sends what is next, unless it has to wait for what is before it. */
  #go() {
    for (const change of [...this.#list]) {
      if (change.phase === "typing") return;
      if (change.phase === "waiting") this.#start(change);
      if (change.phase === "running" && !change.isLate) return;
    }
  }

  #start(change: Change) {
    change.phase = "running";
    const state = this.#answered;
    const preparing = state && change.step?.prepare?.(state);
    change.isPreparing = preparing !== undefined;
    const isSlow = change.isPreparing || change.step?.isSlow === true;
    // What never answers must not hold up all that comes after it.
    change.timer = setTimeout(
      () => {
        change.isLate = true;
        this.#update();
        this.#go();
      },
      isSlow ? SLOW_LIMIT : ANSWER_LIMIT,
    );
    if (preparing) this.#update();
    this.#run(change, preparing).then(
      (isMade) => this.#end(change, isMade),
      (error: unknown) => {
        if (!this.#list.includes(change)) return;
        this.#refusals.push(this.#host.refused(error));
        this.#end(change, false);
      },
    );
  }

  async #run(change: Change, preparing: Promise<void> | undefined): Promise<boolean> {
    const { step, history } = change;
    if (history) return this.#goBackOrOn(change, history);
    if (preparing) {
      await preparing;
      change.isPreparing = false;
    }
    // By now it may have been taken back, or the project closed.
    if (!step || !this.#answered || !this.#list.includes(change)) return false;
    const work = step.work(this.#answered);
    if (!work) return false;
    change.isSent = true;
    const { label, edits } = work;
    const sending = step.send
      ? step.send(this.#answered)
      : this.#host.app.applyEdit({ label, edits });
    return this.#answer(change, await sending);
  }

  async #goBackOrOn(change: Change, { which, target }: History): Promise<boolean> {
    if (target) {
      if (!(await target.finished)) return false;
      // The app can only take back what it did last.
      if (this.#made.at(-1) !== target) return false;
    }
    const label = this.#answered?.[which];
    if (!label || !this.#list.includes(change)) return false;
    if (!this.#answer(change, await this.#host.app[which]())) return false;
    if (which === "undo") this.#made.pop();
    this.#host.say(`${which === "undo" ? "Undone" : "Done again"}: ${label}`);
    return true;
  }

  #answer(change: Change, state: ProjectState): boolean {
    if (!this.#list.includes(change)) return false;
    this.#host.answered(state);
    return true;
  }

  #end(change: Change, isMade: boolean) {
    clearTimeout(change.timer);
    change.finish(isMade);
    if (!this.#list.includes(change)) return;
    if (isMade) {
      change.phase = "done";
      if (change.history?.which !== "undo") this.#made.push(change);
      this.#host.closeMessages(change.messages);
    } else this.#remove(change);
    // What was made is only remembered as long as something before it is not answered.
    while (this.#list[0]?.phase === "done") this.#list.shift();
    if (this.#list.length === 0) this.#made = [];
    this.#update();
    this.#go();
  }

  #remove(change: Change) {
    this.#list = this.#list.filter((one) => one !== change);
  }

  /** A change that changes nothing is no step. */
  #dropIfNothing(change: Change) {
    if (change.history || change.hasEffect !== false) return;
    this.#remove(change);
    change.finish(false);
    this.#update();
  }

  // ---- What the user sees ----

  #update() {
    // While something is taken back that the app has just made, it is not shown again.
    const isGoingBack = this.#list.some(
      ({ history, phase, isLate }) => history?.target && phase !== "done" && !isLate,
    );
    if (!isGoingBack || !this.#answered) this.#base = this.#answered;
    const shown = this.#list.filter(({ phase, isUnwanted }) => phase !== "done" && !isUnwanted);
    const pending = this.#pending;
    this.seen = {
      open: this.#base && keepSame(this.seen.open, this.#onTopOf(this.#base, isGoingBack)),
      answered: this.#answered,
      typed: Object.fromEntries(shown.flatMap(({ typed }) => (typed ? [entry(typed)] : []))),
      making: shown.flatMap(({ step }) =>
        step?.shows && "making" in step.shows ? [step.shows.making] : [],
      ),
      copying: shown.flatMap(({ step, isPreparing }) =>
        isPreparing && step?.shows && "copyFor" in step.shows ? [step.shows.copyFor] : [],
      ),
      isWaiting: pending.length > 0,
    };
    if (pending.length === 0) for (const end of [...this.#waitingForAll]) end();
    this.#host.changed();
  }

  #onTopOf(base: ProjectState, isBehind: boolean): ProjectState {
    let { project, graphics } = base;
    for (const change of this.#list) {
      if (change.isUnwanted || (change.phase === "done" && !isBehind)) continue;
      if (change.history) {
        // What the app will answer is not known, so what comes after it is worked out then.
        if (!change.history.target && !change.isLate && change.phase !== "done") break;
        continue;
      }
      const work = change.step?.work({ ...base, project, graphics });
      change.hasEffect = work !== undefined;
      if (!work) continue;
      change.label = work.label;
      const all = work.graphics ? [...graphics, ...work.graphics] : graphics;
      ({ project, graphics } = withEdits({ project, graphics: all }, work.edits));
    }
    const undo = this.#newest()?.label ?? base.undo;
    const again = this.#again.at(-1);
    const isNew = this.#list.some(
      ({ phase, isUnwanted, history }) => phase !== "done" && !isUnwanted && !history,
    );
    let redo = isNew && !again ? null : base.redo;
    if (again && again !== "app") redo = again.label;
    const isSame = project === base.project && graphics === base.graphics;
    if (isSame && undo === base.undo && redo === base.redo) return base;
    const problems = project === base.project ? base.problems : movedProblems(base, project);
    return { ...base, project, graphics, problems, undo, redo };
  }
}

/**
 * The newer of two values, made of the parts of the older one wherever they say the same. Every
 * answer of the app is all new, and without this all of the window would be drawn again.
 */
function keepSame<T>(before: T | undefined, now: T): T {
  if (Object.is(before, now) || !isObject(before) || !isObject(now)) return now;
  if (Array.isArray(before) !== Array.isArray(now)) return now;
  const keys = Object.keys(now);
  const next = (Array.isArray(now) ? [] : {}) as Record<string, unknown>;
  let isSame = Object.keys(before).length === keys.length;
  for (const key of keys) {
    next[key] = keepSame(before[key], now[key]);
    if (!Object.is(next[key], before[key]) || !(key in before)) isSame = false;
  }
  return (isSame ? before : next) as T;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const entry = ({ key, value }: { key: string; value: SettingValue }) => [key, value] as const;

const PLACE = /^tracks\[(\d+)\]\.clips\[(\d+)\]/;

/** A problem names a clip by its place in the project. This finds the place that it has now. */
function movedProblems({ project: before, problems }: ProjectState, now: ProjectState["project"]) {
  const places = new Map(
    now.tracks.flatMap(({ clips }, t) =>
      clips.map(({ id }, c) => [id, `tracks[${t}].clips[${c}]`] as const),
    ),
  );
  return problems.flatMap((problem): Problem[] => {
    const [place, track, clip] = PLACE.exec(problem.path) ?? [];
    if (place === undefined) return [problem];
    const id = before.tracks[Number(track)]?.clips[Number(clip)]?.id;
    const now = places.get(id ?? "");
    return now ? [{ ...problem, path: `${now}${problem.path.slice(place.length)}` }] : [];
  });
}

// What the window knows, and everything it asks of the app. The screens show `state` and call the
// methods here; none of them talks to the app itself. `docs/agreements/commands.md` says what each
// command and event promises.

import type { Stage } from "@motionwright/preview-clock";
import {
  changeSpeed,
  clipFor,
  endCutOff,
  endOf,
  freePlace,
  hasRoom,
  isCutOffAt,
  type Place,
  trackKindFor,
} from "@motionwright/timeline-ui";
import { createContext, useContext, useSyncExternalStore } from "react";
import {
  Changes,
  CLOSING_PATIENCE,
  editStep,
  type Make,
  type Making,
  PATIENCE,
  type Seen,
  type Step,
} from "./changes.ts";
import { Playhead } from "./editor/playhead.ts";
import type {
  App,
  Clip,
  ClipId,
  Edit,
  EditRequest,
  ExportState,
  Graphic,
  GraphicId,
  GraphicTemplate,
  HelperStatus,
  ImportState,
  MediaId,
  MediaItem,
  MediaView,
  NewTrack,
  Project,
  ProjectState,
  QuitBlocked,
  RecentProject,
  SaveStatus,
  SettingValue,
  SetupState,
  Shape,
  Track,
} from "./real-app.ts";
import { watchCalls } from "./watch-calls.ts";

/** How long a file that was just imported is marked as new. */
const NEW_FOR = 6000;
const MOST_NOTICES = 3;

/** Why the app may not close yet. The question that the user reads has words of its own. */
const WORK_UNDER_WAY = "An export or an import is not finished yet.";

export type Import = ImportState & { importId: string; name: string };

export interface Notice {
  id: string;
  text: string;
  /** It is about a change that was refused, so the next change that works ends it. */
  isAboutEdit: boolean;
}

/** Something is in the way when the user wants to leave the project or to close the app. */
export interface Question {
  /** Work under way that would end, or a project that cannot be saved or not yet. */
  about: "work" | "saving";
  leaving: "project" | "app";
  reason: string;
  /**
   * False from the moment on when the app has been asked to close the project: that happens as soon
   * as it is saved, and nothing can stop it.
   */
  canGoOn: boolean;
  /** How often the app has asked. It has to hear of each time that it is on the screen. */
  times: number;
  isTrying: boolean;
}

export interface State extends Seen {
  connection: "starting" | "ready" | "failed";
  appVersion: string;
  helper: HelperStatus;
  setup: SetupState | undefined;
  recent: RecentProject[] | undefined;
  /** The project as the user sees it, with all that is still on its way to the app. */
  open: ProjectState | undefined;
  /** The project as the app has it. The preview shows this one, because the app draws it. */
  answered: ProjectState | undefined;
  /** Something is typed, held or on its way, so not all is in the project yet. */
  isWaiting: boolean;
  /** A project is being opened, made or closed. */
  isMoving: boolean;
  /** The project closes as soon as it is saved, so it takes no more changes. */
  isClosing: boolean;
  save: SaveStatus;
  selection: readonly ClipId[];
  imports: readonly Import[];
  /** Files whose import has just ended well. */
  added: readonly MediaId[];
  making: readonly Making[];
  /** Clips that are getting a copy of their graphic. */
  copying: readonly ClipId[];
  views: Readonly<Record<MediaId, MediaView>>;
  /** Why a graphic could not be drawn, by its id. */
  failures: Readonly<Record<GraphicId, string>>;
  /** What the preview says of a clip that it cannot show or play. */
  clipProblems: Readonly<Record<ClipId, string>>;
  /** What the user has typed or dragged that is not in the project yet. */
  typed: Readonly<Record<string, SettingValue>>;
  export:
    | ExportState
    /** The changes before it have to be in the project first. After a while it says which. */
    | { state: "settling"; waitingFor: string | undefined }
    | { state: "choosing" }
    | undefined;
  /** The export under way had a graphic to draw. Those from an earlier export are used again. */
  hasDrawn: boolean;
  question: Question | undefined;
  notices: readonly Notice[];
  /** How many commands have not answered in time. */
  late: number;
  /** What a screen reader says next. */
  said: { text: string; times: number };
}

/** What belongs to one project. What is open, and what waits, is in `Changes`. */
const NOTHING_OPEN = {
  ...{ selection: [], imports: [], added: [] },
  ...{ views: {}, failures: {}, clipProblems: {}, export: undefined, hasDrawn: false },
  question: undefined,
  save: { state: "saved" },
} satisfies Partial<State>;

export class Editor {
  readonly app: App;
  readonly playhead = new Playhead();
  state: State = {
    ...NOTHING_OPEN,
    ...{ open: undefined, answered: undefined, typed: {}, making: [], copying: [] },
    ...{ isWaiting: false, isHeldUp: false, isClosing: false },
    ...{ connection: "starting", appVersion: "", helper: { state: "starting" } },
    ...{ setup: undefined, recent: undefined, isMoving: false },
    ...{ notices: [], late: 0, said: { text: "", times: 0 } },
  };

  readonly #listeners = new Set<() => void>();
  #stops: Promise<() => void>[] = [];
  /** Counts the starts, so that the answers to an earlier one are ignored. */
  #run = 0;
  /** The newest state that was shown, also of a project that is closed by now. */
  #revision = -1;
  #eventCount = { helper: 0, setup: 0, export: 0 };
  readonly #changes: Changes;
  /** A project is being opened, so its first state may come at any time. */
  #isOpening = false;
  /** The user leaves, though an export or an import under way ends with that. */
  #mayStopWork = false;
  /** The attempt to leave that is under way. A new one, or going on working, takes its place. */
  #leaving: object | undefined;
  /** Counts the projects that were left, so that a late answer about one touches no other. */
  #timesLeft = 0;
  /** What is closing the project: this window, the app that ends, or the user, without saving. */
  readonly #closing = new Set<"project" | "app" | "unsaved">();
  /** Counts how often the app has said why it cannot close. */
  #timesBlocked = 0;
  #closingTimer: ReturnType<typeof setTimeout> | undefined;
  /** The export that waits for the changes before it. */
  #exporting: object | undefined;
  readonly #askedViews = new Map<MediaId, { again: boolean }>();
  /** Files whose view could not be read. They are asked for again when the app says so. */
  readonly #failedViews = new Set<MediaId>();
  /** The newest question about each graphic's preview, and the key it was answered with. */
  readonly #previews = new Map<GraphicId, { asked: number; answered: number; key?: string }>();
  /** The last failure of each graphic, for a key that is not known yet. */
  readonly #earlyFailures = new Map<GraphicId, { key: string; reason: string }>();
  /** What the user has been told about the open project already. */
  readonly #toldProblems = new Set<string>();
  /** Where clips end that were too slow for the room before the next one, by clip and speed. */
  readonly #cutOffs = new Map<string, number>();
  /** Other parts of the window that hold a change back for a moment, such as the timeline. */
  readonly #holding = new Set<() => void>();
  #isHolding = false;
  /** How often clips have been chosen, to see whether somebody has chosen others meanwhile. */
  #choices = 0;

  constructor(app: App) {
    const watched = watchCalls(app, (answered) => {
      this.#set({ late: this.state.late + 1 });
      void answered.then(() => this.#set({ late: this.state.late - 1 }));
    });
    this.app = { ...watched, prepareGraphic: (id) => this.#prepareGraphic(watched, id) };
    this.#changes = new Changes({
      app: this.app,
      changed: () => this.#showSeen(),
      answered: (state) => this.#show(state),
      messages: () => this.state.notices.flatMap((one) => (one.isAboutEdit ? [one.id] : [])),
      closeMessages: (ids) => {
        const notices = this.state.notices.filter(({ id }) => !ids.includes(id));
        if (notices.length < this.state.notices.length) this.#set({ notices });
      },
      refused: (error) => {
        this.tell(sentence(error), true);
        return sentence(error);
      },
      say: (text) => this.say(text),
      letGo: () => {
        for (const send of this.#holding) send();
      },
    });
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  #set(changes: Partial<State>) {
    this.state = { ...this.state, ...changes };
    // Once the work is over, there is nothing to ask about, and the user stays where they are.
    if (this.state.question?.about === "work" && !isWorking(this.state)) {
      this.state = { ...this.state, question: undefined };
    }
    for (const listener of [...this.#listeners]) listener();
  }

  // ---- Starting and stopping ----

  /** Listens to the app, then asks how things are. It can be called again after a failure. */
  async start(): Promise<void> {
    this.stop();
    const run = ++this.#run;
    const isCurrent = () => run === this.#run;
    if (this.state.connection === "failed") this.#set({ connection: "starting" });
    const { app } = this;
    const hear =
      <Payload>(listener: (payload: Payload) => void) =>
      (payload: Payload) => {
        if (isCurrent()) listener(payload);
      };
    this.#stops = [
      app.onHelperStatusChanged(
        hear((helper) => {
          this.#eventCount.helper += 1;
          this.#set({ helper });
        }),
      ),
      app.onSetupChanged(
        hear((setup) => {
          this.#eventCount.setup += 1;
          this.#set({ setup });
        }),
      ),
      app.onExportChanged(
        hear((state) => {
          this.#eventCount.export += 1;
          // While nothing is drawn, its share stays at 0.
          const hasDrawn =
            state.state === "rendering"
              ? state.share > 0
              : state.state === "combining" && this.state.hasDrawn;
          this.#set({ export: state, hasDrawn });
        }),
      ),
      app.onProjectChanged(
        hear((state) => {
          // One that comes late must not open again what the user has left.
          if (this.state.answered || this.#isOpening) this.#show(state);
        }),
      ),
      app.onSaveChanged(hear((save) => this.#set({ save }))),
      app.onClosing(hear(({ attempt }) => void this.#getReadyToClose(attempt))),
      app.onQuitBlocked(hear((blocked) => this.#quitBlocked(blocked))),
      app.onImportChanged(hear((change) => this.#importChanged(change))),
      app.onFilesDropped(hear((files) => this.#dropped(files))),
      app.onMediaViewChanged(
        hear(({ mediaId }) => {
          this.#failedViews.delete(mediaId);
          this.#askView(mediaId);
        }),
      ),
      app.onGraphicFailed(hear((failure) => this.#graphicFailed(failure))),
      app.onGraphicRendered(
        hear(({ graphicId, key }) => {
          if (this.#previews.get(graphicId)?.key === key) this.#forgetFailure(graphicId);
        }),
      ),
    ];
    try {
      // Ask only once listening, so that no change is missed in between.
      await Promise.all(this.#stops);
      const before = { ...this.#eventCount };
      const [status, setup, recent] = await Promise.all([
        app.appStatus(),
        app.setupStatus(),
        app.recentProjects(),
      ]);
      if (!isCurrent()) return;
      this.#set({ connection: "ready", appVersion: status.appVersion, recent });
      // An event that came in the meantime is newer than the answer.
      if (this.#eventCount.helper === before.helper) this.#set({ helper: status.helper });
      if (this.#eventCount.setup === before.setup) this.#set({ setup });
      if (this.state.setup?.state === "needed") await this.startSetup();
    } catch (error) {
      if (!isCurrent()) return;
      console.error(error);
      this.#set({ connection: "failed" });
    }
  }

  stop() {
    this.#run += 1;
    for (const stop of this.#stops) {
      // If listening was refused, there is nothing to stop.
      stop.then(
        (end) => end(),
        () => {},
      );
    }
    this.#stops = [];
  }

  async retryHelper(): Promise<void> {
    const before = this.#eventCount.helper;
    this.#set({ helper: { state: "starting" } });
    try {
      const { helper } = await this.app.retryHelper();
      if (this.#eventCount.helper === before) this.#set({ helper });
    } catch (error) {
      this.#set({ helper: { state: "failed", reason: sentence(error) } });
    }
  }

  async startSetup(): Promise<void> {
    const before = this.#eventCount.setup;
    try {
      await this.app.startSetup();
    } catch (error) {
      if (this.#eventCount.setup === before) {
        this.#set({ setup: { state: "failed", reason: sentence(error) } });
      }
    }
  }

  // ---- What the user reads and hears ----

  /** Shows a sentence until the user closes it. */
  tell(text: string, isAboutEdit = false) {
    const others = this.state.notices.filter((notice) => notice.text !== text);
    const notice = { id: crypto.randomUUID(), text, isAboutEdit };
    this.#set({ notices: [...others, notice].slice(-MOST_NOTICES) });
  }

  closeNotice(id: string) {
    this.#set({ notices: this.state.notices.filter((notice) => notice.id !== id) });
  }

  /** Lets a screen reader say something that others can see. */
  say(text: string) {
    this.#set({ said: { text, times: this.state.said.times + 1 } });
  }

  // ---- Opening and leaving projects ----

  createProject(name: string, shape: Shape) {
    return this.#open(() => this.app.createProject(name, shape));
  }

  openProject(folder: string) {
    return this.#open(() => this.app.openProject(folder));
  }

  chooseProject() {
    return this.#open(() => this.app.chooseProject());
  }

  async #open(how: () => Promise<ProjectState | null>): Promise<void> {
    if (this.state.isMoving) return;
    this.#set({ isMoving: true, notices: [] });
    this.#isOpening = true;
    try {
      const state = await how();
      if (state) this.#show(state);
    } catch (error) {
      this.tell(sentence(error));
      await this.#refreshRecent();
    } finally {
      this.#isOpening = false;
      this.#set({ isMoving: false });
    }
  }

  /**
   * Closes the project and goes back to the list. The user is asked if work under way would end, or
   * if the project cannot be saved.
   */
  async leave(): Promise<void> {
    if (this.state.isMoving || this.state.isClosing || !this.state.open || this.#leaving) return;
    this.playhead.pause();
    await this.#leave("project");
  }

  /**
   * Sends what is held back, and closes the project. The user is asked if that does not work, or
   * takes long. A change that is refused meanwhile stops it, and the user reads why.
   */
  async #leave(leaving: Question["leaving"]): Promise<void> {
    if (this.#hasWorkToLose()) return this.#ask(leaving, WORK_UNDER_WAY, { about: "work" });
    const own = {};
    this.#leaving = own;
    const settled = await this.#changes.settle();
    // The user may have decided to go on working.
    if (this.#leaving !== own) return;
    this.#leaving = undefined;
    if (settled.state === "refused") {
      this.tell(settled.reason, true);
      this.goOnWorking();
      return;
    }
    if (settled.state === "late") {
      this.#ask(leaving, settled.reason);
      return;
    }
    // Files can have been dropped on the window in the meantime.
    if (this.#hasWorkToLose()) return this.#ask(leaving, WORK_UNDER_WAY, { about: "work" });
    const before = this.#timesLeft;
    this.#beginClosing("project", leaving);
    try {
      await this.app.closeProject(false);
    } catch (error) {
      if (before !== this.#timesLeft) return;
      this.#endClosing("project");
      this.#ask(leaving, sentence(error));
      return;
    }
    if (before !== this.#timesLeft) return;
    if (leaving !== "app" && this.state.question?.leaving !== "app") return this.#left();
    try {
      await this.app.quitWithoutSaving();
    } catch (error) {
      // The project is closed by now, so there is nothing to go back to.
      await this.#left();
      this.tell(sentence(error));
    }
  }

  /** From now on nothing can stop the closing. If it takes long, the window says so. */
  #beginClosing(what: "project" | "app", leaving: Question["leaving"]) {
    this.#closing.add(what);
    this.#set({ isClosing: true });
    this.#setQuestion({ canGoOn: false });
    clearTimeout(this.#closingTimer);
    this.#closingTimer = setTimeout(() => {
      const isApp = leaving === "app" || this.state.question?.leaving === "app";
      this.#ask(
        leaving,
        isApp
          ? "MotionWright closes as soon as the project is saved."
          : "The project closes as soon as it is saved.",
      );
    }, PATIENCE);
  }

  /** The app has said that it does not close the project after all. */
  #endClosing(what: "project" | "app" | "unsaved") {
    this.#closing.delete(what);
    if (this.#closing.size > 0) return;
    clearTimeout(this.#closingTimer);
    this.#set({ isClosing: false });
  }

  async leaveWithoutSaving(): Promise<void> {
    const { question, open } = this.state;
    if (!question || !open || this.#closing.has("unsaved")) return;
    const before = this.#timesLeft;
    this.#leaving = undefined;
    this.#closing.add("unsaved");
    this.#set({ isClosing: true });
    this.#setQuestion({ isTrying: true, canGoOn: false });
    try {
      if (question.leaving === "app") await this.app.quitWithoutSaving();
      else {
        await this.app.closeProject(true);
        if (before === this.#timesLeft) await this.#left();
      }
    } catch (error) {
      if (before !== this.#timesLeft) return;
      this.#endClosing("unsaved");
      this.#ask(question.leaving, sentence(error));
    }
  }

  /** Leaves in the usual way, though an export or an import under way ends with that. */
  async closeAnyway(): Promise<void> {
    const { question } = this.state;
    if (question?.about !== "work") return;
    this.#mayStopWork = true;
    this.#set({ question: undefined });
    // One that still waits for a change would begin as soon as that is made.
    if (this.state.export?.state === "settling") await this.cancelExport();
    await this.#leave(question.leaving);
  }

  /** An export or an import is under way that ends if the project is closed. */
  #hasWorkToLose() {
    return !this.#mayStopWork && isWorking(this.state);
  }

  async tryLeavingAgain(): Promise<void> {
    const { question } = this.state;
    if (!question?.canGoOn || question.isTrying) return;
    this.#setQuestion({ isTrying: true });
    await this.#leave(question.leaving);
  }

  /**
   * The user closes the app. It waits for a short time until the window says that everything is in
   * the project. If something is not, or if work under way would end, the app stays open, and
   * `onQuitBlocked` brings the reason back. Only then is the user asked, because an app that got no
   * answer in time closes all the same.
   */
  async #getReadyToClose(attempt: number) {
    const before = this.#timesBlocked;
    let problem: string | null = WORK_UNDER_WAY;
    if (!this.#hasWorkToLose()) {
      const settled = await this.#changes.settle(CLOSING_PATIENCE);
      if (settled.state !== "done") problem = settled.reason;
      // Files can have been dropped on the window in the meantime.
      else if (!this.#hasWorkToLose()) problem = null;
    }
    const isStillAsked = before === this.#timesBlocked && this.state.open !== undefined;
    if (problem === null && isStillAsked) this.#beginClosing("app", "app");
    try {
      await this.app.readyToClose(attempt, problem);
    } catch (error) {
      // The app goes on without an answer.
      console.error(error);
    }
  }

  #quitBlocked({ reason, stillSaving }: QuitBlocked) {
    if (!stillSaving) {
      this.#timesBlocked += 1;
      this.#endClosing("app");
      if (this.#hasWorkToLose()) {
        this.#ask("app", WORK_UNDER_WAY, { about: "work", isFromApp: true });
        return;
      }
      if (reason === WORK_UNDER_WAY) {
        this.#workHasEnded();
        return;
      }
    }
    this.#ask("app", reason, { isFromApp: true, canGoOn: !stillSaving });
  }

  /** The app stays open because of work that is over by now, so there is nothing to ask about. */
  #workHasEnded() {
    if (this.#closing.size === 0) this.#set({ question: undefined });
    // The app counts an attempt to close it as unanswered until it hears this.
    this.app.quitBlockedShown().catch((error: unknown) => console.error(error));
  }

  /** Goes back to the project, unless it is closing already. */
  goOnWorking() {
    if (this.state.question?.canGoOn === false) return;
    this.#leaving = undefined;
    this.#mayStopWork = false;
    this.#set({ question: undefined });
  }

  /** Asks the user, or changes the question that is on the screen. */
  #ask(
    leaving: Question["leaving"],
    reason: string,
    {
      about = "saving",
      isFromApp = false,
      canGoOn = true,
    }: { about?: Question["about"]; isFromApp?: boolean; canGoOn?: boolean } = {},
  ) {
    const before = this.state.question;
    this.#set({
      question: {
        about,
        // Closing the app closes the project too.
        leaving: before?.leaving === "app" ? "app" : leaving,
        reason,
        canGoOn: canGoOn && this.#closing.size === 0,
        times: (before?.times ?? 0) + (isFromApp ? 1 : 0),
        isTrying: this.#closing.has("unsaved"),
      },
    });
  }

  #setQuestion(changes: Partial<Question>) {
    const { question } = this.state;
    if (question) this.#set({ question: { ...question, ...changes } });
  }

  async #left() {
    this.#timesLeft += 1;
    this.#leaving = undefined;
    this.#mayStopWork = false;
    this.#closing.clear();
    clearTimeout(this.#closingTimer);
    this.#exporting = undefined;
    this.#changes.clear();
    this.#askedViews.clear();
    this.#failedViews.clear();
    this.#previews.clear();
    this.#earlyFailures.clear();
    this.#set({ ...NOTHING_OPEN, isClosing: false, notices: [] });
    await this.#refreshRecent();
  }

  async #refreshRecent() {
    try {
      this.#set({ recent: await this.app.recentProjects() });
    } catch (error) {
      // The list that is shown stays. It is only a convenience.
      console.error(error);
    }
  }

  /** Shows a state of the project, unless a newer one has been shown already. */
  #show(next: ProjectState) {
    if (next.revision <= this.#revision) return;
    this.#revision = next.revision;
    const before = this.state.answered;
    if (before?.folder !== next.folder) {
      this.#toldProblems.clear();
      this.#cutOffs.clear();
    }
    if (before && before.folder !== next.folder) {
      this.#changes.clear();
      this.#failedViews.clear();
      this.#set(NOTHING_OPEN);
    }
    this.#changes.take(next);
    for (const { id } of next.project.media) {
      const isKnown = this.state.views[id] || this.#askedViews.has(id) || this.#failedViews.has(id);
      if (!isKnown) this.#askView(id);
    }
    // The timeline shows the problems of clips. What is left is about the whole project.
    for (const { path, message } of next.problems) {
      if (path.startsWith("tracks[") || this.#toldProblems.has(message)) continue;
      this.#toldProblems.add(message);
      this.tell(message);
    }
  }

  /** Shows what the user has done, whether the app has answered or not. */
  #showSeen() {
    const { seen } = this.#changes;
    const { selection } = this.state;
    const clips = new Set(
      seen.open?.project.tracks.flatMap((track) => track.clips.map(({ id }) => id)),
    );
    const kept = selection.filter((id) => clips.has(id));
    this.#set({
      ...seen,
      isWaiting: seen.isWaiting || this.#isHolding,
      selection: kept.length === selection.length ? selection : kept,
    });
  }

  // ---- Edits ----

  select(selection: readonly ClipId[]) {
    this.#choices += 1;
    this.#set({ selection });
  }

  /**
   * Chooses what is being added as soon as it is shown, because the next key is meant for it, and
   * for no other clip. `isMade` says whether it was made in the end. If not, the choice goes back.
   * A choice that the user has made meanwhile stays.
   */
  async #chooseNew(
    shown: readonly ClipId[],
    isMade: Promise<boolean>,
    whenMade?: () => ClipId | undefined,
  ): Promise<boolean> {
    const before = this.state.selection;
    this.select(shown);
    const choices = this.#choices;
    const isDone = await isMade;
    if (choices !== this.#choices) return isDone;
    const { open } = this.state;
    const made = whenMade?.();
    if (!isDone) this.select(before.filter((id) => open && findClip(open, id)));
    else if (made) this.select([made]);
    return isDone;
  }

  /** Makes an edit, worked out from what the user sees. The answer says whether it was made. */
  edit(make: Make): Promise<boolean> {
    if (this.state.isClosing) return Promise.resolve(false);
    return this.#changes.add(editStep(make));
  }

  async undo(): Promise<void> {
    if (!this.state.isClosing) return this.#changes.undo();
  }

  async redo(): Promise<void> {
    if (!this.state.isClosing) return this.#changes.redo();
  }

  /** Lets a part of the window send what it holds back whenever something else has to be done. */
  onSettle(send: () => void) {
    this.#holding.add(send);
    return () => void this.#holding.delete(send);
  }

  /** Whether such a part holds something back, which is then not saved yet. */
  setHolding(isHolding: boolean) {
    this.#isHolding = isHolding;
    this.#set({ isWaiting: isHolding || this.#changes.seen.isWaiting });
  }

  /** Sends all that is held back, so that whatever comes next is worked out after it. */
  letGo() {
    this.#changes.letGo();
  }

  /** Sends all that is held back, and waits until it is in the project, but not for long. */
  settle() {
    return this.#changes.settle();
  }

  /**
   * Keeps what the user types or drags, and sends it as one edit after a moment of quiet. `key`
   * names what is changed, a clip and what it is about it; `typed` holds the value until the project has it. While something is
   * dragged, `isHeld` keeps it back until `release`.
   */
  later(
    key: string,
    value: SettingValue,
    make: (state: ProjectState, value: SettingValue) => EditRequest | undefined,
    isHeld = false,
  ) {
    const step: Step = {
      work: (state) => make(state, value),
      fits: (state) => findClip(state, clipOf(key)) !== undefined,
    };
    if (!this.state.isClosing) this.#changes.type(key, value, step, isHeld);
  }

  /** Sends what was typed or dragged now, for example because the user has left the field. */
  release(key: string) {
    this.#changes.release(key);
  }

  // ---- The speed of a clip ----

  /** The request that plays a clip at another speed. */
  changeSpeed(project: Project, clipId: ClipId, percent: number): EditRequest | undefined {
    const request = changeSpeed(project, clipId, percent);
    const end = endCutOff(project, clipId, percent);
    const changed = request?.edits.find((edit) => edit.type === "updateClip");
    if (end !== undefined) this.#cutOffs.set(`${clipId}/${changed?.speedPercent}`, end);
    return request;
  }

  /** Whether the end of a clip cannot be seen since it became slower, because of the next clip. */
  isCutOff(project: Project, { id, speedPercent }: Clip): boolean {
    const end = this.#cutOffs.get(`${id}/${speedPercent}`);
    return end !== undefined && isCutOffAt(project, id, end);
  }

  // ---- The settings of a graphic ----

  /** What a setting of a clip's graphic is now, with what is typed but not sent. */
  valueOf(clipId: ClipId, settingId: string): SettingValue | null | undefined {
    const typed = this.state.typed[`${clipId}/${settingId}`];
    if (typed !== undefined) return typed;
    const graphic = this.state.open && graphicOf(this.state.open, clipId);
    return graphic && settingValue(graphic, settingId);
  }

  setValue(clipId: ClipId, settingId: string, value: SettingValue, isHeld = false) {
    const step = this.#graphicStep(clipId, settingId, value);
    if (!this.state.isClosing) {
      this.#changes.type(`${clipId}/${settingId}`, value, step, isHeld);
    }
  }

  /** Changes what one clip shows. A graphic that another clip shows too is copied first. */
  #graphicStep(clipId: ClipId, settingId: string, value: SettingValue): Step {
    /** Stands for the copy until there is one. */
    let copyId: GraphicId = crypto.randomUUID();
    let hasCopy = false;
    const work = (state: ProjectState) => {
      const graphic = graphicOf(state, clipId);
      if (!graphic || settingValue(graphic, settingId) === value) return undefined;
      const setting = graphic.settings.find(({ id }) => id === settingId);
      const label = `Change ${lowerFirst(setting?.label ?? "setting")}`;
      const isCopied = isShared(state, clipId, graphic.id);
      const graphicId = isCopied ? copyId : graphic.id;
      const edits: Edit[] = [{ type: "setGraphicValue", graphicId, settingId, value }];
      if (!isCopied) return { label, edits };
      edits.unshift({ type: "setClipGraphic", clipId, graphicId });
      const isThere = state.graphics.some(({ id }) => id === copyId);
      return { label, edits, graphics: isThere ? [] : [{ ...graphic, id: copyId }] };
    };
    return {
      work,
      fits: (state) => findClip(state, clipId) !== undefined,
      shows: { copyFor: clipId },
      prepare: (state) => {
        const graphic = graphicOf(state, clipId);
        if (hasCopy || !graphic || !work(state) || !isShared(state, clipId, graphic.id)) return;
        return this.app.copyGraphic(graphic.id).then((id) => {
          copyId = id;
          hasCopy = true;
        });
      },
    };
  }

  // ---- Adding clips ----

  /** Adds a graphic at the playhead, or at the place where the user has dropped it. */
  async addGraphic(template: GraphicTemplate, wanted?: { trackId: string; start: number }) {
    this.letGo();
    const { open } = this.state;
    if (!open || this.state.isClosing) return;
    const { num, den } = open.project.frameRate;
    const length = Math.max(1, Math.round((template.seconds * num) / den));
    const place: Place =
      wanted ?? freePlace(open.project, "graphics", this.playhead.frame, length, this.state.making);
    const { start } = place;
    const { name } = template;
    const label = `Add ${lowerFirst(name)}`;
    const track = newTrack(open, "graphics");
    /**
     * Where it goes. It has a track of its own if there is no room, and also if the track that it
     * was meant for is not there, because the graphic that was to bring it could not be made.
     */
    const trackFor = ({ project }: ProjectState): { trackId: string; made: NewTrack | null } => {
      if ("trackId" in place && project.tracks.some(({ id }) => id === place.trackId)) {
        return { trackId: place.trackId, made: null };
      }
      const index = "newTrackAt" in place ? place.newTrackAt : project.tracks.length;
      return { trackId: track.id, made: { index: Math.min(index, project.tracks.length), track } };
    };
    const making = { id: crypto.randomUUID(), name, trackId: "", start, length };
    const adding = this.#changes.add({
      work: (state) => {
        const { trackId, made } = trackFor(state);
        making.trackId = trackId;
        return { label, edits: made ? [{ type: "addTrack", ...made }] : [] };
      },
      send: (state) => {
        const { trackId, made } = trackFor(state);
        making.trackId = trackId;
        return this.app.addGraphic(template.id, trackId, start, made);
      },
      shows: { making },
    });
    this.say(`Making ${lowerFirst(name)}`);
    const made = () =>
      this.state.open?.project.tracks
        .find((one) => one.id === making.trackId)
        ?.clips.find((one) => one.start === start)?.id;
    // Until it is made there is no clip that could be chosen, only the place that is kept for it.
    const isDone = await this.#chooseNew([], adding, made);
    // The user may have taken it back.
    if (isDone && made()) this.say(`${name} added`);
  }

  /** Adds a file at the playhead if there is room, and otherwise after the last clip. */
  async addMedia(item: MediaItem, wanted?: { trackId: string; start: number }): Promise<void> {
    this.letGo();
    let clip: Clip | undefined;
    const adding = this.edit(({ project }) => {
      const kind = trackKindFor(item);
      clip = clipFor(item, this.playhead.frame, project.frameRate);
      const label = `Add ${nameOf(item)}`;
      const track = project.tracks.find(({ id }) => id === wanted?.trackId);
      if (wanted && track && hasRoom(track, wanted.start, clip.length, this.state.making)) {
        clip.start = wanted.start;
        return { label, edits: [{ type: "addClip", trackId: track.id, clip }] };
      }
      const { making } = this.state;
      const place = freePlace(project, kind, clip.start, clip.length, making);
      if ("trackId" in place) {
        return { label, edits: [{ type: "addClip", trackId: place.trackId, clip }] };
      }
      const top = project.tracks.findLast((one) => one.kind === kind);
      if (top) {
        const taken = making.filter(({ trackId }) => trackId === top.id);
        clip.start = Math.max(0, ...[...top.clips, ...taken].map(endOf));
        return { label, edits: [{ type: "addClip", trackId: top.id, clip }] };
      }
      const made = { ...newTrack({ project }, kind), clips: [clip] };
      return { label, edits: [{ type: "addTrack", index: place.newTrackAt, track: made }] };
    });
    // It is on the timeline by now, though the app has not answered.
    if (!clip || !(await this.#chooseNew([clip.id], adding))) return;
    this.say(`${nameOf(item)} added to the timeline`);
  }

  // ---- Files ----

  async chooseFiles(): Promise<void> {
    try {
      await this.app.chooseMedia();
    } catch (error) {
      this.tell(sentence(error));
    }
  }

  async importFiles(files: string[]): Promise<void> {
    try {
      await this.app.importMedia(files);
    } catch (error) {
      this.tell(sentence(error));
    }
  }

  #dropped(files: string[]) {
    if (this.state.isClosing) {
      this.tell("The project is being closed, so these files were not added.");
    } else if (this.state.open) void this.importFiles(files);
    else if (this.state.setup?.state === "ready") {
      this.tell("Make or open a project first. Then drop your files on it.");
    } else {
      this.tell(
        "MotionWright is still getting ready. Once it is, make or open a project, and drop your files on it.",
      );
    }
  }

  forgetImport(importId: string) {
    this.#set({ imports: this.state.imports.filter((one) => one.importId !== importId) });
  }

  #importChanged({ file, ...change }: { importId: string; file: string } & ImportState) {
    if (!this.state.open) return;
    const name = file.split(/[\\/]/).at(-1) ?? file;
    const known = this.state.imports.findIndex(({ importId }) => importId === change.importId);
    if (change.state === "done") {
      this.forgetImport(change.importId);
      this.#set({ added: [...this.state.added, change.mediaId] });
      this.say(`${name} is imported`);
      setTimeout(() => {
        this.#set({ added: this.state.added.filter((id) => id !== change.mediaId) });
      }, NEW_FOR);
      return;
    }
    const next: Import = { ...change, name };
    const imports =
      known < 0 ? [...this.state.imports, next] : this.state.imports.with(known, next);
    this.#set({ imports });
    if (change.state === "failed") this.say(`${name} could not be imported. ${change.reason}`);
  }

  #askView(mediaId: MediaId) {
    const asked = this.#askedViews.get(mediaId);
    if (asked) {
      asked.again = true;
      return;
    }
    if (!this.state.answered?.project.media.some(({ id }) => id === mediaId)) return;
    const question = { again: false };
    this.#askedViews.set(mediaId, question);
    void this.app.mediaView(mediaId).then(
      (view) => {
        if (this.#askedViews.get(mediaId) !== question) return;
        this.#askedViews.delete(mediaId);
        this.#set({ views: { ...this.state.views, [mediaId]: view } });
        if (question.again) this.#askView(mediaId);
      },
      (error: unknown) => {
        // The clip is shown without its pictures. If its file is missing, the project says so.
        console.error(error);
        if (this.#askedViews.get(mediaId) !== question) return;
        this.#askedViews.delete(mediaId);
        if (question.again) this.#askView(mediaId);
        else this.#failedViews.add(mediaId);
      },
    );
  }

  // ---- Drawing graphics ----

  /** Asks for a graphic's preview, for the stage, and keeps its key to know which events count. */
  async #prepareGraphic(app: App, graphicId: GraphicId) {
    const before = this.#previews.get(graphicId) ?? { asked: 0, answered: 0 };
    const asked = before.asked + 1;
    this.#previews.set(graphicId, { ...before, asked });
    const preview = await app.prepareGraphic(graphicId);
    const now = this.#previews.get(graphicId);
    if (!now || asked < now.answered) return preview;
    if (now.key !== preview.key) this.#forgetFailure(graphicId);
    if (preview.renderedUrl) this.#forgetFailure(graphicId);
    this.#previews.set(graphicId, { ...now, answered: asked, key: preview.key });
    const early = this.#earlyFailures.get(graphicId);
    if (early?.key === preview.key && !preview.renderedUrl) {
      this.#graphicFailed({ graphicId, ...early });
    }
    return preview;
  }

  #graphicFailed({ graphicId, key, reason }: { graphicId: string; key: string; reason: string }) {
    if (this.#previews.get(graphicId)?.key !== key) {
      this.#earlyFailures.set(graphicId, { key, reason });
      return;
    }
    this.#earlyFailures.delete(graphicId);
    this.#set({ failures: { ...this.state.failures, [graphicId]: reason } });
  }

  #forgetFailure(graphicId: GraphicId) {
    const { open, failures, clipProblems } = this.state;
    const { [graphicId]: failure, ...others } = failures;
    if (failure !== undefined) this.#set({ failures: others });
    // A graphic that has changed is loaded anew, so what was said of it no longer counts.
    const kept = Object.entries(clipProblems).filter(([clipId]) => {
      const source = open && findClip(open, clipId)?.source;
      return !(source?.type === "graphic" && source.graphicId === graphicId);
    });
    if (kept.length < Object.keys(clipProblems).length) {
      this.#set({ clipProblems: Object.fromEntries(kept) });
    }
  }

  /** Asks for a graphic again after it could not be drawn. */
  async drawAgain(graphicId: GraphicId): Promise<void> {
    this.#forgetFailure(graphicId);
    try {
      await this.app.prepareGraphic(graphicId);
    } catch (error) {
      this.#set({ failures: { ...this.state.failures, [graphicId]: sentence(error) } });
    }
  }

  /** Follows a stage, and the problems it tells of. Answers with what ends that. */
  showOn(stage: Stage): () => void {
    const release = this.playhead.follow(stage);
    const stop = stage.on("problem", ({ clipId, message }) => {
      const { [clipId]: _, ...others } = this.state.clipProblems;
      this.#set({ clipProblems: message === null ? others : { ...others, [clipId]: message } });
    });
    return () => {
      stop();
      release();
    };
  }

  // ---- Exporting ----

  async startExport(scale: 1 | 2): Promise<void> {
    if (isExporting(this.state.export) || this.state.isClosing) return;
    this.playhead.pause();
    this.letGo();
    if (this.state.isWaiting && !(await this.#settleForExport())) return;
    this.#set({ export: { state: "choosing" } });
    const before = this.#eventCount.export;
    try {
      await this.app.startExport({ scale });
    } catch (error) {
      if (this.#eventCount.export === before) {
        this.#set({ export: { state: "failed", reason: sentence(error) } });
      }
    }
  }

  /** Waits for the changes that belong into the video, as long as the user wants to. */
  async #settleForExport(): Promise<boolean> {
    const own = {};
    this.#exporting = own;
    let waitingFor: string | undefined;
    for (;;) {
      this.#set({ export: { state: "settling", waitingFor } });
      const settled = await this.#changes.settle();
      if (this.#exporting !== own) return false;
      if (settled.state === "done") return true;
      if (settled.state === "refused") {
        const reason = `Your last change could not be made, so nothing was exported. ${settled.reason}`;
        this.#set({ export: { state: "failed", reason } });
        return false;
      }
      waitingFor = settled.reason;
    }
  }

  async cancelExport(): Promise<void> {
    if (this.state.export?.state === "settling") {
      this.#exporting = undefined;
      this.#set({ export: { state: "cancelled" } });
      return;
    }
    await this.#orTell(() => this.app.cancelExport());
  }

  async showLicences(): Promise<void> {
    await this.#orTell(() => this.app.showLicences());
  }

  async showExport(): Promise<void> {
    await this.#orTell(() => this.app.showExport());
  }

  async #orTell(job: () => Promise<void>) {
    try {
      await job();
    } catch (error) {
      this.tell(sentence(error));
    }
  }
}

/** An `App` rejects with a sentence for the user. */
const sentence = (error: unknown) =>
  error instanceof Error ? error.message : "Something went wrong.";

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

export const nameOf = ({ file }: Pick<MediaItem, "file">) => file.split("/").at(-1) ?? file;

export const isExporting = (state: State["export"]) =>
  state?.state === "settling" ||
  state?.state === "choosing" ||
  state?.state === "rendering" ||
  state?.state === "combining";

export const isImporting = (imports: State["imports"]) =>
  imports.some(({ state }) => state === "copying" || state === "preparing");

/** Whether something is under way that ends when the project is closed. */
const isWorking = (state: State) => isExporting(state.export) || isImporting(state.imports);

function findClip({ project }: Pick<ProjectState, "project">, clipId: ClipId): Clip | undefined {
  return project.tracks.flatMap(({ clips }) => clips).find(({ id }) => id === clipId);
}

function graphicOf(open: ProjectState, clipId: ClipId): Graphic | undefined {
  const source = findClip(open, clipId)?.source;
  return source?.type === "graphic"
    ? open.graphics.find(({ id }) => id === source.graphicId)
    : undefined;
}

/** Whether another clip or a transition uses the graphic of this clip too. */
const isShared = ({ project }: ProjectState, clipId: ClipId, graphicId: GraphicId) =>
  project.tracks.some(({ clips }) =>
    clips.some(
      ({ id, source, transitionIn }) =>
        (id !== clipId && source.type === "graphic" && source.graphicId === graphicId) ||
        transitionIn?.matte === graphicId,
    ),
  );

/** The clip that a key for something typed names. */
const clipOf = (key: string) => key.split("/")[0] ?? "";

/** What a setting is: the value that was chosen, or its default. */
export function settingValue(
  { settings, values }: Graphic,
  settingId: string,
): SettingValue | null | undefined {
  return values[settingId] ?? settings.find(({ id }) => id === settingId)?.default;
}

const KIND_NAMES = { graphics: "Graphics", footage: "Footage", sound: "Sound" };

export function newTrack({ project }: Pick<ProjectState, "project">, kind: Track["kind"]): Track {
  const names = new Set(project.tracks.map(({ name }) => name));
  let name = KIND_NAMES[kind];
  for (let number = 2; names.has(name); number++) name = `${KIND_NAMES[kind]} ${number}`;
  return { id: crypto.randomUUID(), kind, name, muted: false, hidden: false, clips: [] };
}

// ---- For the screens ----

const EditorContext = createContext<Editor | undefined>(undefined);
export const EditorProvider = EditorContext.Provider;

export function useEditor(): Editor {
  const editor = useContext(EditorContext);
  if (!editor) throw new Error("This part of the window has no editor.");
  return editor;
}

/** A part of the state. The screen is drawn again when that part becomes another one. */
export function useEditorState<Part>(select: (state: State) => Part): Part {
  const editor = useEditor();
  return useSyncExternalStore(editor.subscribe, () => select(editor.state));
}

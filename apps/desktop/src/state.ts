// What the window knows, and everything it asks of the app. The screens show `state` and call the
// methods here; none of them talks to the app itself. `docs/agreements/commands.md` says what each
// command and event promises.

import type { Stage } from "@motionwright/preview-clock";
import {
  clipFor,
  endOf,
  freePlace,
  hasRoom,
  type Place,
  type Taken,
  trackKindFor,
} from "@motionwright/timeline-ui";
import { createContext, useContext, useSyncExternalStore } from "react";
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
  ProjectState,
  RecentProject,
  SaveStatus,
  SettingValue,
  SetupState,
  Shape,
  Track,
} from "./real-app.ts";
import { ANSWER_LIMIT, watchCalls } from "./watch-calls.ts";

/** How long the user has to pause before what they type or drag is sent. */
const QUIET = 400;
/** How long a file that was just imported is marked as new. */
const NEW_FOR = 6000;
const MOST_NOTICES = 3;

export type Import = ImportState & { importId: string; name: string };

/** A graphic that is being made, and the place that is kept for it. */
export interface Making extends Taken {
  id: string;
  name: string;
}

export interface Notice {
  id: string;
  text: string;
  /** It is about a change that was refused, so the next change that works ends it. */
  isAboutEdit: boolean;
}

/** The project cannot be saved, and the user wants to leave it or to close the app. */
export interface Question {
  leaving: "project" | "app";
  reason: string;
  /** How often it was asked. The app has to hear of each time that it is on the screen. */
  times: number;
  isTrying: boolean;
}

export interface State {
  connection: "starting" | "ready" | "failed";
  appVersion: string;
  helper: HelperStatus;
  setup: SetupState | undefined;
  recent: RecentProject[] | undefined;
  open: ProjectState | undefined;
  /** A project is being opened, made or closed. */
  isMoving: boolean;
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
  export: ExportState | { state: "choosing" } | undefined;
  question: Question | undefined;
  notices: readonly Notice[];
  /** How many commands have not answered in time. */
  late: number;
  /** What a screen reader says next. */
  said: { text: string; times: number };
}

const NOTHING_OPEN = {
  ...{ open: undefined, selection: [], imports: [], added: [], making: [], copying: [] },
  ...{ views: {}, failures: {}, clipProblems: {}, typed: {}, export: undefined },
  question: undefined,
  save: { state: "saved" },
} satisfies Partial<State>;

/** Works out a request from the project as it is when its turn comes. */
type Make = (state: ProjectState) => EditRequest | undefined;

export class Editor {
  readonly app: App;
  readonly playhead = new Playhead();
  state: State = {
    ...NOTHING_OPEN,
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
  /** Edits wait here for the one before them. */
  #queue: Promise<unknown> = Promise.resolve();
  /** What is typed but not sent, by what it changes. */
  readonly #unsent = new Map<
    string,
    { timer: ReturnType<typeof setTimeout> | undefined; send: () => void }
  >();
  readonly #sending = new Set<Promise<void>>();
  /** The copies of graphics that are being made, by the clip they are for. */
  readonly #copies = new Map<ClipId, { id: Promise<GraphicId>; isUnwanted: boolean }>();
  readonly #askedViews = new Map<MediaId, { again: boolean }>();
  /** The newest question about each graphic's preview, and the key it was answered with. */
  readonly #previews = new Map<GraphicId, { asked: number; answered: number; key?: string }>();
  /** The last failure of each graphic, for a key that is not known yet. */
  readonly #earlyFailures = new Map<GraphicId, { key: string; reason: string }>();
  /** What the user has been told about the open project already. */
  readonly #toldProblems = new Set<string>();
  /** Other parts of the window that hold a change back for a moment, such as the timeline. */
  readonly #holding = new Set<() => void>();

  constructor(app: App) {
    const watched = watchCalls(app, (answered) => {
      this.#set({ late: this.state.late + 1 });
      void answered.then(() => this.#set({ late: this.state.late - 1 }));
    });
    this.app = { ...watched, prepareGraphic: (id) => this.#prepareGraphic(watched, id) };
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  #set(changes: Partial<State>) {
    this.state = { ...this.state, ...changes };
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
          this.#set({ export: state });
        }),
      ),
      app.onProjectChanged(hear((state) => this.#show(state))),
      app.onSaveChanged(hear((save) => this.#set({ save }))),
      app.onQuitBlocked(hear(({ reason }) => this.#ask("app", reason))),
      app.onImportChanged(hear((change) => this.#importChanged(change))),
      app.onFilesDropped(hear((files) => this.#dropped(files))),
      app.onMediaViewChanged(hear(({ mediaId }) => this.#askView(mediaId))),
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
    try {
      const state = await how();
      if (state) this.#show(state);
    } catch (error) {
      this.tell(sentence(error));
      await this.#refreshRecent();
    } finally {
      this.#set({ isMoving: false });
    }
  }

  /** Closes the project and goes back to the list. If it cannot be saved, the user is asked. */
  async leave(): Promise<void> {
    if (this.state.isMoving || !this.state.open) return;
    this.playhead.pause();
    this.#set({ isMoving: true });
    try {
      await this.settle();
      await this.app.closeProject(false);
      await this.#left();
    } catch (error) {
      this.#ask("project", sentence(error));
    } finally {
      this.#set({ isMoving: false });
    }
  }

  async leaveWithoutSaving(): Promise<void> {
    const leaving = this.state.question?.leaving ?? "project";
    this.#setQuestion({ isTrying: true });
    try {
      if (leaving === "app") {
        await this.app.quitWithoutSaving();
        return;
      }
      await this.app.closeProject(true);
      await this.#left();
    } catch (error) {
      this.#setQuestion({ isTrying: false, reason: sentence(error) });
    }
  }

  async tryLeavingAgain(): Promise<void> {
    const leaving = this.state.question?.leaving;
    if (!leaving || this.state.question?.isTrying) return;
    this.#setQuestion({ isTrying: true });
    try {
      await this.app.closeProject(false);
      if (leaving === "app") await this.app.quitWithoutSaving();
      else await this.#left();
    } catch (error) {
      this.#setQuestion({ isTrying: false, reason: sentence(error) });
    }
  }

  goOnWorking() {
    this.#set({ question: undefined });
  }

  #ask(leaving: Question["leaving"], reason: string) {
    const times = (this.state.question?.times ?? 0) + 1;
    this.#set({ question: { leaving, reason, times, isTrying: false } });
  }

  #setQuestion(changes: Partial<Question>) {
    const { question } = this.state;
    if (question) this.#set({ question: { ...question, ...changes } });
  }

  async #left() {
    for (const { timer } of this.#unsent.values()) clearTimeout(timer);
    this.#unsent.clear();
    this.#copies.clear();
    this.#askedViews.clear();
    this.#previews.clear();
    this.#earlyFailures.clear();
    this.#set({ ...NOTHING_OPEN, notices: [] });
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
    const before = this.state.open;
    if (before?.folder !== next.folder) this.#toldProblems.clear();
    if (before && before.folder !== next.folder) this.#set(NOTHING_OPEN);
    const clips = new Set(next.project.tracks.flatMap((track) => track.clips.map(({ id }) => id)));
    const kept = this.state.selection.filter((id) => clips.has(id));
    this.#set({
      open: next,
      selection: kept.length === this.state.selection.length ? this.state.selection : kept,
    });
    for (const { id } of next.project.media) {
      if (!this.state.views[id] && !this.#askedViews.has(id)) this.#askView(id);
    }
    // The timeline shows the problems of clips. What is left is about the whole project.
    for (const { path, message } of next.problems) {
      if (path.startsWith("tracks[") || this.#toldProblems.has(message)) continue;
      this.#toldProblems.add(message);
      this.tell(message);
    }
  }

  // ---- Edits ----

  select(selection: readonly ClipId[]) {
    this.#set({ selection });
  }

  /**
   * Sends an edit once those before it are answered, so that each is worked out from the newest
   * state. The answer says whether it was made.
   */
  edit(make: Make): Promise<boolean> {
    return this.#inTurn(async () => {
      const { open } = this.state;
      const request = open && make(open);
      if (!request) return false;
      this.#show(await this.app.applyEdit(request));
      return true;
    });
  }

  async undo(): Promise<void> {
    this.letGo();
    const waiting = [...this.#copies.entries()].filter(([, copy]) => !copy.isUnwanted);
    if (waiting.length > 0) {
      // The newest change is the one that waits for its copy, so that is what is taken back.
      for (const [clipId, copy] of waiting) {
        copy.isUnwanted = true;
        this.#forgetTyped((key) => key.startsWith(`${clipId}/`));
      }
      return;
    }
    await this.#goBackOrOn("undo", "Undone");
  }

  async redo(): Promise<void> {
    this.letGo();
    await this.#goBackOrOn("redo", "Done again");
  }

  #goBackOrOn(which: "undo" | "redo", done: string): Promise<boolean> {
    return this.#inTurn(async () => {
      const label = this.state.open?.[which];
      if (!label) return false;
      this.#show(await this.app[which]());
      this.say(`${done}: ${label}`);
      return true;
    });
  }

  #inTurn(job: () => Promise<boolean>): Promise<boolean> {
    const result = this.#queue.then(job).then(
      (isDone) => {
        if (isDone) {
          this.#set({ notices: this.state.notices.filter(({ isAboutEdit }) => !isAboutEdit) });
        }
        return isDone;
      },
      (error: unknown) => {
        this.tell(sentence(error), true);
        return false;
      },
    );
    // A command that never answers must not hold up all that comes after it.
    let timer: ReturnType<typeof setTimeout>;
    const tooLate = new Promise((resolve) => {
      timer = setTimeout(resolve, ANSWER_LIMIT);
    });
    this.#queue = Promise.race([result, tooLate]).finally(() => clearTimeout(timer));
    return result;
  }

  /** Lets a part of the window send what it holds back whenever something else has to be done. */
  onSettle(send: () => void) {
    this.#holding.add(send);
    return () => void this.#holding.delete(send);
  }

  /** Sends all that is held back, so that whatever comes next is worked out after it. */
  letGo() {
    for (const send of this.#holding) send();
    for (const { timer, send } of [...this.#unsent.values()]) {
      clearTimeout(timer);
      send();
    }
  }

  /** Sends all that is held back, and waits until it is in the project. */
  async settle(): Promise<void> {
    this.letGo();
    await Promise.all(this.#sending);
    await this.#queue;
  }

  /**
   * Keeps what the user types or drags, and sends it as one edit after a moment of quiet. `key`
   * names what is changed; `typed` holds the value until the project has it. While something is
   * dragged, `isHeld` keeps it back until `release`.
   */
  later(
    key: string,
    value: SettingValue,
    commit: (value: SettingValue) => Promise<unknown>,
    isHeld = false,
  ) {
    clearTimeout(this.#unsent.get(key)?.timer);
    const send = () => {
      this.#unsent.delete(key);
      const sending = commit(value).then(() => {
        this.#sending.delete(sending);
        // Unless the user has gone on in the meantime.
        if (!this.#unsent.has(key) && this.state.typed[key] === value) {
          this.#forgetTyped((other) => other === key);
        }
      });
      this.#sending.add(sending);
    };
    this.#unsent.set(key, { timer: isHeld ? undefined : setTimeout(send, QUIET), send });
    this.#set({ typed: { ...this.state.typed, [key]: value } });
  }

  /** Sends what was typed or dragged now, for example because the user has left the field. */
  release(key: string) {
    const unsent = this.#unsent.get(key);
    clearTimeout(unsent?.timer);
    unsent?.send();
  }

  #forgetTyped(which: (key: string) => boolean) {
    const { typed } = this.state;
    const kept = Object.entries(typed).filter(([key]) => !which(key));
    if (kept.length < Object.keys(typed).length) this.#set({ typed: Object.fromEntries(kept) });
  }

  // ---- The settings of a graphic ----

  /** What a setting of a clip's graphic is now, with what is typed but not sent. */
  valueOf(clipId: ClipId, settingId: string): SettingValue | null | undefined {
    const typed = this.state.typed[`${clipId}/${settingId}`];
    if (typed !== undefined) return typed;
    const graphic = this.#graphicOf(clipId);
    return graphic && settingValue(graphic, settingId);
  }

  setValue(clipId: ClipId, settingId: string, value: SettingValue, isHeld = false) {
    const commit = (last: SettingValue) => this.#changeGraphic(clipId, settingId, last);
    this.later(`${clipId}/${settingId}`, value, commit, isHeld);
  }

  #graphicOf(clipId: ClipId): Graphic | undefined {
    const { open } = this.state;
    const source = open && findClip(open, clipId)?.source;
    return source?.type === "graphic"
      ? open?.graphics.find(({ id }) => id === source.graphicId)
      : undefined;
  }

  /** Whether another clip or a transition uses the graphic of this clip too. */
  #isShared(open: ProjectState, clipId: ClipId, graphicId: GraphicId): boolean {
    return open.project.tracks.some(({ clips }) =>
      clips.some(
        ({ id, source, transitionIn }) =>
          (id !== clipId && source.type === "graphic" && source.graphicId === graphicId) ||
          transitionIn?.matte === graphicId,
      ),
    );
  }

  /** Changes what one clip shows. A graphic that another clip shows too is copied first. */
  async #changeGraphic(clipId: ClipId, settingId: string, value: SettingValue): Promise<void> {
    const { open } = this.state;
    const graphic = this.#graphicOf(clipId);
    if (!open || !graphic || settingValue(graphic, settingId) === value) return;
    let copy: GraphicId | undefined;
    if (this.#isShared(open, clipId, graphic.id)) {
      const under = this.#copies.get(clipId);
      const copying = under && !under.isUnwanted ? under : this.#startCopy(clipId, graphic.id);
      try {
        copy = await copying.id;
      } catch (error) {
        this.tell(sentence(error), true);
        return;
      }
      if (copying.isUnwanted) return;
    }
    await this.edit((now) => {
      const source = findClip(now, clipId)?.source;
      if (source?.type !== "graphic") return undefined;
      const edits: Edit[] = [];
      let graphicId = source.graphicId;
      if (copy && graphicId !== copy && this.#isShared(now, clipId, graphicId)) {
        graphicId = copy;
        edits.push({ type: "setClipGraphic", clipId, graphicId });
      }
      const setting = graphic.settings.find(({ id }) => id === settingId);
      const label = `Change ${lowerFirst(setting?.label ?? "setting")}`;
      return { label, edits: [...edits, { type: "setGraphicValue", graphicId, settingId, value }] };
    });
  }

  #startCopy(clipId: ClipId, graphicId: GraphicId) {
    const copy = { id: this.app.copyGraphic(graphicId), isUnwanted: false };
    this.#copies.set(clipId, copy);
    this.#set({ copying: [...this.state.copying, clipId] });
    const end = () => {
      if (this.#copies.get(clipId) === copy) this.#copies.delete(clipId);
      this.#set({ copying: this.state.copying.filter((id) => id !== clipId) });
    };
    copy.id.then(end, end);
    return copy;
  }

  // ---- Adding clips ----

  /** Adds a graphic at the playhead, or at the place where the user has dropped it. */
  async addGraphic(template: GraphicTemplate, wanted?: { trackId: string; start: number }) {
    this.letGo();
    const { open, selection } = this.state;
    if (!open) return;
    const { num, den } = open.project.frameRate;
    const length = Math.max(1, Math.round((template.seconds * num) / den));
    const place: Place =
      wanted ?? freePlace(open.project, "graphics", this.playhead.frame, length, this.state.making);
    const track = "newTrackAt" in place ? newTrack(open, "graphics") : undefined;
    const trackId = "newTrackAt" in place ? (track?.id ?? "") : place.trackId;
    const { start } = place;
    const id = crypto.randomUUID();
    const { name } = template;
    this.#set({ making: [...this.state.making, { id, name, trackId, start, length }] });
    this.say(`Making ${lowerFirst(name)}`);
    try {
      if (track && "newTrackAt" in place) {
        const index = place.newTrackAt;
        const edits: Edit[] = [{ type: "addTrack", index, track }];
        if (!(await this.edit(() => ({ label: "Add track", edits })))) return;
      }
      const state = await this.app.addGraphic(template.id, trackId, start);
      this.#show(state);
      const clip = state.project.tracks
        .find((one) => one.id === trackId)
        ?.clips.find((one) => one.start === start);
      // The user may be busy with another clip by now.
      if (clip && this.state.selection === selection) this.select([clip.id]);
      this.say(`${name} added`);
    } catch (error) {
      this.tell(sentence(error), true);
      if (track) await this.#removeEmptyTrack(track.id);
    } finally {
      this.#set({ making: this.state.making.filter((one) => one.id !== id) });
    }
  }

  async #removeEmptyTrack(trackId: string) {
    const notices = this.state.notices;
    await this.edit(({ project }) => {
      const isEmpty = project.tracks.find(({ id }) => id === trackId)?.clips.length === 0;
      return isEmpty
        ? { label: "Remove track", edits: [{ type: "removeTrack", trackId }] }
        : undefined;
    });
    this.#set({ notices });
  }

  /** Adds a file at the playhead if there is room, and otherwise after the last clip. */
  async addMedia(item: MediaItem, wanted?: { trackId: string; start: number }): Promise<void> {
    this.letGo();
    let clip: Clip | undefined;
    const isDone = await this.edit(({ project }) => {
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
    if (!isDone || !clip) return;
    this.select([clip.id]);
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
    if (this.state.open) void this.importFiles(files);
    else this.tell("Make or open a project first. Then drop your files on it.");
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
    if (!this.state.open?.project.media.some(({ id }) => id === mediaId)) return;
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
        if (this.#askedViews.get(mediaId) === question) this.#askedViews.delete(mediaId);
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
    // The stage says what is wrong with a clip, but not when it is right again. A graphic that has
    // changed is loaded anew, so what was said of it no longer counts.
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
      this.#set({ clipProblems: { ...this.state.clipProblems, [clipId]: message } });
    });
    return () => {
      stop();
      release();
    };
  }

  // ---- Exporting ----

  async startExport(scale: 1 | 2): Promise<void> {
    if (isExporting(this.state.export)) return;
    this.playhead.pause();
    this.#set({ export: { state: "choosing" } });
    const before = this.#eventCount.export;
    try {
      await this.settle();
      await this.app.startExport({ scale });
    } catch (error) {
      if (this.#eventCount.export === before) {
        this.#set({ export: { state: "failed", reason: sentence(error) } });
      }
    }
  }

  async cancelExport(): Promise<void> {
    await this.#orTell(() => this.app.cancelExport());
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
  state?.state === "choosing" || state?.state === "rendering" || state?.state === "combining";

function findClip({ project }: Pick<ProjectState, "project">, clipId: ClipId): Clip | undefined {
  return project.tracks.flatMap(({ clips }) => clips).find(({ id }) => id === clipId);
}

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

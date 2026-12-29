// The app without Rust, so that the screens run in an ordinary browser and in tests. It has the
// methods of `real-app.ts` and keeps everything in memory, over the launch video that the tests of
// the project format use. Nothing in the app that people get imports it.
import graphicTitle from "../../../crates/mw-project/tests/fixtures/launch-video/graphics/title-a1b2/graphic.json";
import graphicWipe from "../../../crates/mw-project/tests/fixtures/launch-video/graphics/wipe-c3d4/graphic.json";
import launchVideo from "../../../crates/mw-project/tests/fixtures/launch-video/motionwright.json";
import { applyEdits, type Document, findProblems } from "./fake-edits.ts";
import { drawGraphic, makeSound, renderedUrl, viewOf } from "./fake-files.ts";
import {
  type App,
  type AppStatus,
  type Edit,
  type ExportState,
  type Graphic,
  type ImportState,
  type MediaItem,
  NOT_MADE,
  type Project,
  type ProjectState,
  type Setting,
  type SetupState,
  type Shape,
  type Track,
} from "./real-app.ts";

export type { App } from "./real-app.ts";

/** What each event says, by its name without `on`. */
export type AppEvents = {
  [Name in keyof App as Name extends `on${infer Event}`
    ? Uncapitalize<Event>
    : never]: App[Name] extends (listener: (payload: infer Payload) => void) => unknown
    ? Payload
    : never;
};

export type FakeApp = App & {
  /**
   * Sends an event as Rust would, such as files dropped on the window. After a save that failed,
   * the project cannot be saved, nor closed without `discard`, until one is sent that worked.
   * After `closing`, the app waits for `readyToClose` with the same `attempt`, and for as long as
   * that takes.
   */
  send<Name extends keyof AppEvents>(event: Name, payload: AppEvents[Name]): void;
};

const HOME = "C:\\Users\\You\\Documents\\MotionWright";

const STATUS: AppStatus = {
  appVersion: "0.1.0",
  helper: { state: "ready", helperVersion: "0.1.0", nodeVersion: "v22.24.0" },
};

const SIZES = {
  wide: { id: "16x9", width: 1920, height: 1080 },
  tall: { id: "9x16", width: 1080, height: 1920 },
  square: { id: "1x1", width: 1080, height: 1080 },
};

/** Stands in for Rust. */
export function createFakeApp({
  pace = 150,
  renderPace = 1500,
  firstLaunch = false,
}: {
  /** The milliseconds between two steps of an import, a save, an export or the set-up. */
  pace?: number;
  /** The milliseconds it takes to render a graphic. */
  renderPace?: number;
  /** Whether Chrome and FFmpeg still have to be downloaded. */
  firstLaunch?: boolean;
} = {}): FakeApp {
  const listeners = new Map<string, Set<(payload: never) => void>>();
  /** Why the project cannot be saved, if it cannot. */
  let failure: string | undefined;
  /** The attempt to close the app for which the window has not said yet that it is ready. */
  let closing: number | undefined;
  const send: FakeApp["send"] = (event, payload) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload as never);
  };
  const on =
    <Name extends keyof AppEvents>(event: Name) =>
    async (listener: (payload: AppEvents[Name]) => void) => {
      const all = listeners.get(event) ?? new Set();
      listeners.set(event, all.add(listener));
      return () => void all.delete(listener);
    };
  const pause = (time: number) => new Promise((done) => setTimeout(done, time));
  const step = () => pause(pace);

  /** The projects on the disk, by folder. The one opened last comes first. */
  let disk = new Map<string, Document & { openedAt: number }>([
    [
      `${HOME}\\My launch video`,
      {
        project: launchVideo as unknown as Project,
        graphics: [graphicTitle, graphicWipe] as unknown as Graphic[],
        openedAt: Date.now() - 86_400_000,
      },
    ],
  ]);
  type Step = { label: string; before: Document; after: Document };
  let open:
    | { folder: string; now: Document; done: Step[]; undone: Step[]; copied: Set<string> }
    | undefined;
  let revision = 0;

  const opened = () => {
    if (!open) throw new Error("No project is open.");
    return open;
  };
  const state = (): ProjectState => {
    const { folder, now, done, undone, copied } = opened();
    const undo = done.at(-1)?.label ?? null;
    const redo = undone.at(-1)?.label ?? null;
    const { project } = now;
    const clips = project.tracks.flatMap((track) => track.clips);
    const listed = new Set([
      ...copied,
      ...clips.map(({ source }) => (source.type === "graphic" ? source.graphicId : undefined)),
      ...clips.map(({ transitionIn }) => transitionIn?.matte),
    ]);
    const graphics = now.graphics.filter(({ id }) => listed.has(id));
    const problems = findProblems(now);
    return structuredClone({ revision, folder, project, graphics, problems, undo, redo });
  };
  /** Tells the window what the project is now. */
  const changed = () => {
    revision += 1;
    send("projectChanged", state());
    return state();
  };
  const save = async () => {
    const { folder, now } = opened();
    send("saveChanged", { state: "saving" });
    disk.set(folder, { ...now, openedAt: disk.get(folder)?.openedAt ?? Date.now() });
    await step();
    if (failure === undefined) send("saveChanged", { state: "saved" });
    else send("saveChanged", { state: "failed", reason: failure });
  };
  /** Closes the project, unless it cannot be saved. */
  const close = () => {
    if (open && failure !== undefined) throw new Error(failure);
    open = undefined;
    waiting.length = 0;
  };
  const goTo = (document: Document) => {
    opened().now = document;
    void save();
    return changed();
  };
  const take = (label: string, after: Document) => {
    const project = opened();
    project.done.push({ label, before: project.now, after });
    project.undone = [];
    return goTo(after);
  };
  const openFolder = (folder: string) => {
    const found = disk.get(folder);
    if (!found) throw new Error("There is no project in this folder.");
    if (open?.folder !== folder) close();
    const { project, graphics } = found;
    disk.delete(folder);
    disk = new Map([[folder, { project, graphics, openedAt: Date.now() }], ...disk]);
    open = { folder, now: { project, graphics }, done: [], undone: [], copied: new Set() };
    waiting.length = 0;
    return changed();
  };
  const findItem = (mediaId: string) => {
    const item = opened().now.project.media.find(({ id }) => id === mediaId);
    if (!item) throw new Error("This file is no longer in the project.");
    return item;
  };
  const findGraphic = (graphicId: string) => {
    const graphic = opened().now.graphics.find(({ id }) => id === graphicId);
    if (!graphic) throw new Error("This graphic is no longer in the project.");
    return graphic;
  };

  /** The views that are made already, or are being made, by the id of the item. */
  const views = new Map<string, "making" | "made">();
  const makeView = async (mediaId: string) => {
    views.set(mediaId, "making");
    await step();
    views.set(mediaId, "made");
    if (open?.now.project.media.some(({ id }) => id === mediaId)) {
      send("mediaViewChanged", { mediaId });
    }
  };

  /** The graphics to render, the next one last, and the keys of those that are done. */
  const waiting: { graphicId: string; key: string }[] = [];
  const rendered = new Set<string>();
  let rendering = false;
  const renderAll = async () => {
    if (rendering) return;
    rendering = true;
    for (let next = waiting.at(-1); next; next = waiting.at(-1)) {
      await pause(renderPace);
      const at = waiting.indexOf(next);
      // It has changed since, or the project was closed.
      if (at < 0) continue;
      waiting.splice(at, 1);
      rendered.add(next.key);
      send("graphicRendered", { ...next, url: renderedUrl });
    }
    rendering = false;
  };

  async function importFile(
    file: string,
    project: typeof open,
    tell: (state: ImportState) => void,
  ): Promise<void> {
    if (open !== project) {
      tell({ state: "cancelled" });
      return;
    }
    const item = describeFile(file);
    if (!item) {
      tell({ state: "failed", reason: "MotionWright cannot read this kind of file." });
      return;
    }
    for (const state of ["copying", "preparing"] as const) {
      for (const share of [0, 0.5]) {
        tell({ state, share });
        await step();
      }
    }
    if (!project || open !== project) {
      tell({ state: "cancelled" });
      return;
    }
    const { now } = project;
    const name = file.split(/[\\/]/).at(-1) ?? file;
    item.file = freeName(`media/${name}`, (path) =>
      now.project.media.some((other) => other.file.toLowerCase() === path.toLowerCase()),
    );
    const edits = [{ type: "addMedia" as const, item }];
    views.set(item.id, "made");
    take(`Import ${name}`, applyEdits(now, { label: "", edits }));
    tell({ state: "done", mediaId: item.id });
  }
  const importFiles = async (files: string[]) => {
    const project = open;
    for (const file of files) {
      const importId = crypto.randomUUID();
      await importFile(file, project, (state) =>
        send("importChanged", { importId, file, ...state }),
      );
    }
  };

  const sounds = new Map<string, string>();
  let setup: SetupState = firstLaunch
    ? { state: "needed", bytes: 190_000_000 }
    : { state: "ready" };
  const setSetup = (state: SetupState) => {
    setup = state;
    send("setupChanged", state);
  };
  let exporting: { cancelled: boolean } | undefined;
  let exported = false;

  return {
    send(event, payload) {
      if (event === "saveChanged") {
        const status = payload as AppEvents["saveChanged"];
        failure = status.state === "failed" ? status.reason : undefined;
      }
      if (event === "closing") closing = (payload as AppEvents["closing"]).attempt;
      send(event, payload);
    },
    onHelperStatusChanged: on("helperStatusChanged"),
    onProjectChanged: on("projectChanged"),
    onSaveChanged: on("saveChanged"),
    onImportChanged: on("importChanged"),
    onGraphicRendered: on("graphicRendered"),
    onGraphicFailed: on("graphicFailed"),
    onExportChanged: on("exportChanged"),
    onSetupChanged: on("setupChanged"),
    onMediaViewChanged: on("mediaViewChanged"),
    onClosing: on("closing"),
    onQuitBlocked: on("quitBlocked"),
    onFilesDropped: on("filesDropped"),

    async appStatus() {
      return STATUS;
    },
    async retryHelper() {
      return STATUS;
    },

    async createProject(name, shape) {
      close();
      const folder = freeName(`${HOME}\\${name}`, (path) => disk.has(path));
      disk.set(folder, { project: newProject(name, shape), graphics: [], openedAt: 0 });
      return openFolder(folder);
    },
    async openProject(folder) {
      return openFolder(folder);
    },
    async chooseProject() {
      return openFolder(`${HOME}\\My launch video`);
    },
    async closeProject(discard) {
      if (discard) failure = undefined;
      close();
    },
    /** A page in a browser cannot end itself, so this only closes the project. */
    async quitWithoutSaving() {
      failure = undefined;
      close();
    },
    async quitBlockedShown() {},
    async readyToClose(attempt, problem) {
      if (closing !== attempt) return;
      closing = undefined;
      const reason = problem ?? failure;
      if (reason === undefined) close();
      else send("quitBlocked", { reason, stillSaving: false });
    },
    async recentProjects() {
      return [...disk].map(([folder, { project, openedAt }]) => ({
        ...{ name: project.name, folder, openedAt, missing: false },
      }));
    },

    async applyEdit(request) {
      return take(request.label, applyEdits(opened().now, request));
    },
    async undo() {
      const project = opened();
      const last = project.done.pop();
      if (!last) return state();
      project.undone.push(last);
      return goTo(last.before);
    },
    async redo() {
      const project = opened();
      const next = project.undone.pop();
      if (!next) return state();
      project.done.push(next);
      return goTo(next.after);
    },

    async graphicTemplates() {
      return TEMPLATES.map(({ id, name, seconds }) => ({
        ...{ engine: "hyperframes", id, name, seconds },
      }));
    },
    async addGraphic(template, trackId, start, newTrack) {
      const { now } = opened();
      const from = TEMPLATES.find(({ id }) => id === template);
      if (!from) throw new Error("There is no such graphic to start from.");
      if (newTrack && newTrack.track.id !== trackId) throw new Error(NOT_MADE);
      const { num, den } = now.project.frameRate;
      const length = Math.round((from.seconds * num) / den);
      const graphic: Graphic = {
        formatVersion: 1,
        id: crypto.randomUUID(),
        name: from.name,
        engine: { id: "hyperframes", version: "0.1.0" },
        ...{ length, settings: from.settings, values: {}, editedByHand: [] },
      };
      const source = { type: "graphic" as const, graphicId: graphic.id };
      const clip = { id: crypto.randomUUID(), source, start, length, fadeOut: 12 };
      const label = `Add ${from.name.toLowerCase()}`;
      const withIt = { ...now, graphics: [...now.graphics, graphic] };
      const edits: Edit[] = [{ type: "addClip", trackId, clip }];
      if (newTrack) edits.unshift({ type: "addTrack", ...newTrack });
      return take(label, applyEdits(withIt, { label, edits }));
    },
    async copyGraphic(graphicId) {
      const { now } = opened();
      const copy = { ...structuredClone(findGraphic(graphicId)), id: crypto.randomUUID() };
      opened().copied.add(copy.id);
      goTo({ ...now, graphics: [...now.graphics, copy] });
      return copy.id;
    },

    async chooseMedia() {
      opened();
      void importFiles(["C:\\Users\\You\\Videos\\interview.mp4"]);
    },
    async importMedia(files) {
      opened();
      void importFiles(files);
    },
    async mediaView(mediaId) {
      const item = findItem(mediaId);
      const view = viewOf(item, opened().now.project.frameRate);
      if (item.kind === "image" || views.get(mediaId) === "made") return view;
      if (!views.has(mediaId)) void makeView(mediaId);
      return { ...view, preparing: true, strip: null, peaksUrl: null };
    },
    async soundUrl(mediaId, speedPercent) {
      const item = findItem(mediaId);
      if (!item.hasAudio) throw new Error("This file has no sound.");
      const key = `${mediaId} ${speedPercent}`;
      const { frameRate } = opened().now.project;
      const url = sounds.get(key) ?? URL.createObjectURL(makeSound(item, frameRate, speedPercent));
      sounds.set(key, url);
      return url;
    },

    async prepareGraphic(graphicId) {
      const graphic = findGraphic(graphicId);
      const { engine, length, settings, values } = graphic;
      const key = JSON.stringify([graphicId, engine, length, settings, values]);
      const preview = { key, liveUrl: drawGraphic(graphic) };
      const before = waiting.findIndex((other) => other.graphicId === graphicId);
      const [asked] = before < 0 ? [] : waiting.splice(before, 1);
      if (rendered.has(key)) return { ...preview, renderedUrl };
      waiting.push(asked?.key === key ? asked : { graphicId, key });
      void renderAll();
      return { ...preview, renderedUrl: null };
    },

    async startExport({ scale }) {
      const { folder } = opened();
      if (scale !== 1 && scale !== 2) throw new Error("This size cannot be exported.");
      if (exporting) throw new Error("An export is already under way.");
      const job = { cancelled: false };
      exporting = job;
      const tell = (state: ExportState) => send("exportChanged", state);
      void (async () => {
        for (const state of ["rendering", "combining"] as const) {
          for (const share of [0, 0.25, 0.5, 0.75, 1]) {
            if (job.cancelled) break;
            tell({ state, share });
            await step();
          }
        }
        exporting = undefined;
        exported ||= !job.cancelled;
        tell(
          job.cancelled ? { state: "cancelled" } : { state: "done", file: `${folder}\\video.mp4` },
        );
      })();
    },
    async cancelExport() {
      if (exporting) exporting.cancelled = true;
    },
    async showExport() {
      if (!exported) throw new Error("There is no finished export to show.");
    },

    async setupStatus() {
      return setup;
    },
    async startSetup() {
      if (setup.state !== "needed" && setup.state !== "failed") return;
      const total = 190_000_000;
      void (async () => {
        for (const [what, from, to] of [
          ["Chrome", 0, 0.6],
          ["FFmpeg", 0.6, 1],
        ] as const) {
          for (const share of [from, (from + to) / 2, to]) {
            setSetup({ state: "downloading", what, done: Math.round(share * total), total });
            await step();
          }
        }
        setSetup({ state: "checking" });
        await step();
        setSetup({ state: "ready" });
      })();
    },
  };
}

function newProject(name: string, shape: Shape): Project {
  const track = (kind: Track["kind"], name: string): Track => ({
    ...{ id: crypto.randomUUID(), kind, name, muted: false, hidden: false, clips: [] },
  });
  return {
    formatVersion: 1,
    id: crypto.randomUUID(),
    name,
    frameRate: { num: 30, den: 1 },
    sizes: [SIZES[shape]],
    tracks: [
      track("sound", "Music"),
      track("sound", "Voice"),
      track("footage", "Footage"),
      track("graphics", "Graphics"),
    ],
    media: [],
  };
}

/** An item for a file, by the end of its name. Its lengths and sizes are those of the launch video. */
function describeFile(file: string): MediaItem | undefined {
  const id = crypto.randomUUID();
  if (/\.(mp4|mov|webm|mkv)$/i.test(file)) {
    return { id, file, kind: "video", length: 120, width: 64, height: 36, hasAudio: true };
  }
  if (/\.(mp3|wav|m4a)$/i.test(file)) {
    return { id, file, kind: "audio", length: 300, hasAudio: true };
  }
  if (/\.(png|jpe?g)$/i.test(file)) {
    return { id, file, kind: "image", width: 16, height: 16, hasAudio: false };
  }
  return undefined;
}

/** The path, or the first with a number from 2 up that is not taken. */
function freeName(path: string, taken: (path: string) => boolean): string {
  const [, stem = path, extension = ""] = /^(.*?)(\.[^.\\/]*)?$/.exec(path) ?? [];
  let free = path;
  for (let number = 2; taken(free); number++) free = `${stem} ${number}${extension}`;
  return free;
}

const text = (id: string, label: string, words: string): Setting => ({
  ...{ id, label, group: "text", type: "text", default: words, maxLength: 80 },
});
const colour = (id: string, label: string, value: string): Setting => ({
  ...{ id, label, group: "colour", type: "colour", default: value },
});
const choice = (id: string, label: string, ...values: string[]): Setting => ({
  ...{ id, label, group: "other", type: "choice", default: values[0] ?? "" },
  options: values.map((value) => ({
    value: value.toLowerCase().replace(" ", "-"),
    label: value,
  })),
});
const font: Setting = {
  ...{ id: "font", label: "Font", group: "font", type: "font", default: "Inter" },
};
const textColour = colour("text-colour", "Text colour", "#FFFFFF");

/** The four starter graphics of the Phase 1 plan. Their ids and defaults are made up. */
const TEMPLATES: { id: string; name: string; seconds: number; settings: Setting[] }[] = [
  {
    ...{ id: "opening-title", name: "Opening title", seconds: 4 },
    settings: [
      text("headline", "Headline", "Your headline"),
      text("second-line", "Second line", "A few words more"),
      font,
      textColour,
      colour("accent-colour", "Accent colour", "#E8643C"),
      choice("position", "Position", "Left", "Centre"),
    ],
  },
  {
    ...{ id: "name-label", name: "Name label", seconds: 4 },
    settings: [
      text("name", "Name", "Zoë Smith"),
      text("role", "Role", "Founder"),
      font,
      textColour,
      colour("panel-colour", "Panel colour", "#2D2D2D"),
      choice("side", "Side", "Left", "Right"),
    ],
  },
  {
    ...{ id: "call-out", name: "Call-out", seconds: 3 },
    settings: [
      text("text", "Text", "Worth knowing"),
      font,
      textColour,
      colour("panel-colour", "Panel colour", "#2D2D2D"),
      choice("corner", "Corner", "Top left", "Top right", "Bottom left", "Bottom right"),
    ],
  },
  {
    ...{ id: "end-card", name: "End card", seconds: 4 },
    settings: [
      { id: "logo", label: "Logo", group: "other", type: "image", default: null },
      text("headline", "Headline", "Thank you"),
      text("web-address", "Web address", "example.org"),
      font,
      textColour,
      colour("background-colour", "Background colour", "#1F1F1F"),
    ],
  },
];

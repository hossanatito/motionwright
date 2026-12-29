/** What an engine plugin says about itself. */
export interface EngineManifest {
  /** Short and never changed, such as `hyperframes`. The same characters as a setting's id. */
  id: string;
  /** The name people see. */
  name: string;
  /** The plugin's version, which project files store. */
  version: string;
  /** The version of the engine inside, such as that of HyperFrames. */
  engineVersion: string;
  apiVersion: 1;
  /** The licence of the engine itself, as an SPDX expression where one exists. */
  license: string;
  /** What people can start a graphic from, in the order they are shown. */
  templates: EngineTemplate[];
}

export interface EngineTemplate {
  /** What `create` takes. The same characters as a setting's id. */
  id: string;
  /** The name people see. */
  name: string;
  /** How long a graphic made from it is, above zero. */
  seconds: number;
}

/** What the app lends an engine. */
export interface EngineContext {
  /** The only Chrome an engine may use. */
  chromePath: string;
  /** For engines that do not ship their own FFmpeg. */
  ffmpegPath: string;
  ffprobePath: string;
  /** The folder of the fonts that the app ships. Nothing is written there. */
  fontsDir: string;
  /**
   * An existing folder for temporary files and prepared previews. The app owns it, and may empty it
   * between runs. An engine deletes its temporary files when a call ends, but never a preview.
   */
  workDir: string;
  /** For the engine's own words: what failed, which program, exit codes, times, file names. */
  log(text: string): void;
  /**
   * For words that are not the engine's own: what a page or a tool said, setting values. They can
   * hold a user's text, which the app never keeps.
   */
  logGraphic(text: string): void;
}

/** Frames per second as a fraction: 30 is `30/1`, 29.97 is `30000/1001`. */
export interface FrameRate {
  num: number;
  den: number;
}

export interface Size {
  width: number;
  height: number;
}

export type SettingValue = string | number | boolean;

/** Setting values by setting id. A setting that is missing here uses its default. */
export type Values = Record<string, SettingValue>;

export type SettingGroup = "text" | "colour" | "font" | "timing" | "other";

interface SettingBase {
  /** 1 to 64 letters, digits, `.`, `-` or `_`, without a leading dot. No two settings share one. */
  id: string;
  label: string;
  group: SettingGroup;
}

export interface TextSetting extends SettingBase {
  type: "text";
  default: string;
  /** Counted in Unicode characters. */
  maxLength?: number;
}

export interface NumberSetting extends SettingBase {
  type: "number";
  default: number;
  min?: number;
  max?: number;
  step?: number;
}

export interface ColourSetting extends SettingBase {
  type: "colour";
  /** `#RRGGBB` or `#RRGGBBAA`. */
  default: string;
}

export interface ToggleSetting extends SettingBase {
  type: "toggle";
  default: boolean;
}

export interface ChoiceSetting extends SettingBase {
  type: "choice";
  /** The `value` of one of the options. */
  default: string;
  options: { value: string; label: string }[];
}

export interface FontSetting extends SettingBase {
  type: "font";
  default: string;
}

export interface ImageSetting extends SettingBase {
  type: "image";
  /**
   * A path with forward slashes. One that starts `media/` is in the project's media folder; any
   * other is relative to the graphic's own folder. `""` and `null` both mean no picture.
   */
  default: string | null;
}

/** One editable setting of a graphic. The same JSON as `Setting` in the `mw-project` crate. */
export type Setting =
  | TextSetting
  | NumberSetting
  | ColourSetting
  | ToggleSetting
  | ChoiceSetting
  | FontSetting
  | ImageSetting;

export interface GraphicProblem {
  severity: "error" | "warning";
  /** For whoever mends the graphic. It can hold the graphic's own words, so the user is not shown it. */
  message: string;
  file?: string;
  line?: number;
}

export interface GraphicDescription {
  /** In frames, at least 1. Left out, with an error among the problems, if the source cannot tell. */
  length?: number;
  settings: Setting[];
  problems: GraphicProblem[];
}

export interface GraphicTarget {
  /** The graphic's own folder, with its source under `src/`. Only `create` writes to it. */
  folder: string;
  /** The project's folder. A picture setting such as `media/logo.png` is inside it. */
  projectFolder: string;
  values: Values;
  size: Size;
  /**
   * How many pixels a render or a still has for each one of `size`, across and down: 1 if this is
   * left out. The layout stays that of `size`. A preview has no use for it.
   */
  scale?: 1 | 2;
  frameRate: FrameRate;
}

export type RenderFormat = "prores4444" | "webm-alpha" | "png-sequence";

export interface CreateRequest {
  /** The graphic's own folder, made if it is not there yet. The engine writes only to its `src/`. */
  folder: string;
  length: number;
  frameRate: FrameRate;
  /** One of the engine's own starting templates. The engine picks one if this is left out. */
  template?: string;
}

export interface DescribeRequest {
  folder: string;
  frameRate: FrameRate;
}

export interface PreparedPreview {
  /**
   * A new folder to serve, inside `workDir`. The page loads nothing from outside it. It lasts until
   * the app deletes it, once the preview has been replaced or closed.
   */
  root: string;
  /** The page to open, relative to `root`, with forward slashes. */
  entry: string;
}

export interface RenderRequest extends GraphicTarget {
  /** `from` and `to` lie within the graphic: the app holds a last frame itself. */
  from: number;
  /** Not included: 5 to 15 is ten frames. */
  to: number;
  format: RenderFormat;
  /** A file, or for `png-sequence` a folder the engine makes. */
  output: string;
}

export interface StillRequest extends GraphicTarget {
  /** Within the graphic: 0 to its length less 1. */
  frame: number;
  output: string;
}

export interface RenderJob {
  signal: AbortSignal;
  progress(done: number, total: number): void;
}

export interface StillJob {
  signal: AbortSignal;
}

/** What every engine plugin provides. The rules are in `docs/agreements/engine-interface.md`. */
export interface Engine {
  manifest: EngineManifest;
  /** Starts a new graphic from a template. */
  create(ctx: EngineContext, request: CreateRequest): Promise<void>;
  /** Reports length, settings and problems. A broken source is a problem, not a rejection. */
  describe(ctx: EngineContext, request: DescribeRequest): Promise<GraphicDescription>;
  /** Builds a page that follows the editor's clock. */
  preparePreview(ctx: EngineContext, target: GraphicTarget): Promise<PreparedPreview>;
  /** Renders a range of frames with a transparent background. */
  render(ctx: EngineContext, request: RenderRequest, job: RenderJob): Promise<{ frames: number }>;
  /** Renders one frame as a transparent PNG. */
  still(ctx: EngineContext, request: StillRequest, job: StillJob): Promise<void>;
  /** Instructions for the AI that writes graphics for this engine, as Markdown. */
  guide(): Promise<string>;
}

/** From the editor to a graphic's preview page. */
export type ToPage = { mw: 1; type: "show"; frame: number };

/** From a graphic's preview page to the editor. */
export type FromPage =
  | { mw: 1; type: "ready"; length: number }
  | { mw: 1; type: "shown"; frame: number }
  | { mw: 1; type: "problem"; message: string };

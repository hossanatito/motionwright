// What Rust refuses, for `fake-app.ts`: a request it cannot read, and a project that breaks a file
// rule of `docs/agreements/project-format.md`. The real checks are in `crates/mw-project`.
import type { Document } from "./fake-edits.ts";
import {
  type Clip,
  type Edit,
  type EditRequest,
  type MediaItem,
  NOT_MADE,
  type Project,
  type Setting,
  type SettingValue,
  type Track,
} from "./real-app.ts";

/** The largest number that Rust's `u32` holds. */
const MOST = 2 ** 32 - 1;

export function refuse(sentence: string): never {
  throw new Error(sentence);
}

/** Refuses a request that does not have the shape Rust reads. */
export function checkRequest(request: EditRequest): void {
  const readable = shape({ label: text, edits: listOf(edit) });
  if (!readable(request)) refuse(NOT_MADE);
}

/** Whether Rust can read a value that came as JSON. */
type Shape = (value: unknown) => boolean;

const text: Shape = (value) => typeof value === "string";
const yesNo: Shape = (value) => typeof value === "boolean";
const whole: Shape = (value) =>
  Number.isInteger(value) && Number(value) >= 0 && Number(value) <= MOST;
const id: Shape = (value) =>
  text(value) && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(String(value));
const oneOf =
  (...words: string[]): Shape =>
  (value) =>
    text(value) && words.includes(String(value));
const listOf =
  (item: Shape): Shape =>
  (value) =>
    Array.isArray(value) && value.every(item);
/** A field with a default. It may be left out, but may not be `null`. */
const orLeftOut =
  (field: Shape): Shape =>
  (value) =>
    value === undefined || field(value);
const orNull =
  (field: Shape): Shape =>
  (value) =>
    value === null || field(value);
const optional = (field: Shape) => orLeftOut(orNull(field));
const shape =
  (fields: Record<string, Shape>): Shape =>
  (value) =>
    typeof value === "object" &&
    value !== null &&
    Object.entries(fields).every(([name, field]) =>
      field((value as Record<string, unknown>)[name]),
    );

const mediaSource = shape({ type: oneOf("media"), mediaId: id });
const graphicSource = shape({ type: oneOf("graphic"), graphicId: id });
const transition = orNull(shape({ matte: id, length: whole }));
const fit = oneOf("cover", "contain");
const clip = shape({
  id,
  source: (value) => mediaSource(value) || graphicSource(value),
  start: whole,
  length: whole,
  trimStart: orLeftOut(whole),
  speedPercent: orLeftOut(whole),
  volumePercent: orLeftOut(whole),
  fadeIn: orLeftOut(whole),
  fadeOut: orLeftOut(whole),
  fit: orLeftOut(fit),
  transitionIn: orLeftOut(transition),
});
const track = shape({
  id,
  kind: oneOf("graphics", "footage", "sound"),
  name: text,
  muted: orLeftOut(yesNo),
  hidden: orLeftOut(yesNo),
  clips: listOf(clip),
});
const item = shape({
  id,
  file: text,
  kind: oneOf("video", "audio", "image"),
  length: optional(whole),
  width: optional(whole),
  height: optional(whole),
  hasAudio: yesNo,
});
const settingValue: Shape = (value) => text(value) || yesNo(value) || Number.isFinite(value);

type FieldsOf<Type> = Exclude<keyof Extract<Edit, { type: Type }>, "type">;

const EDITS: { [Type in Edit["type"]]: { [Field in FieldsOf<Type>]-?: Shape } } = {
  renameProject: { name: text },
  setSizes: { sizes: listOf(shape({ id: text, width: whole, height: whole })) },
  addTrack: { index: whole, track },
  removeTrack: { trackId: id },
  moveTrack: { trackId: id, index: whole },
  updateTrack: {
    trackId: id,
    name: optional(text),
    muted: optional(yesNo),
    hidden: optional(yesNo),
  },
  addMedia: { item },
  removeMedia: { mediaId: id },
  addClip: { trackId: id, clip },
  removeClip: { clipId: id },
  moveClip: { clipId: id, trackId: id, start: whole },
  trimClip: { clipId: id, start: whole, length: whole, trimStart: whole },
  splitClip: { clipId: id, at: whole, newClipId: id },
  updateClip: {
    clipId: id,
    speedPercent: optional(whole),
    volumePercent: optional(whole),
    fadeIn: optional(whole),
    fadeOut: optional(whole),
    fit: optional(fit),
  },
  setTransition: { clipId: id, transition },
  setClipGraphic: { clipId: id, graphicId: id },
  setGraphicValue: { graphicId: id, settingId: text, value: settingValue },
  resetGraphicValue: { graphicId: id, settingId: text },
};

const edit: Shape = (value) =>
  shape({ type: oneOf(...Object.keys(EDITS)) })(value) && shape(EDITS[(value as Edit).type])(value);

/** Refuses a document that breaks a file rule which an edit can break. */
export function checkDocument({ project, graphics }: Document): void {
  checkSizes(project);
  checkUnique([project.media, project.tracks, project.tracks.flatMap(({ clips }) => clips)]);
  for (const item of project.media) checkItem(item);
  for (const track of project.tracks) {
    for (const clip of track.clips) checkClip(clip, track.kind, project.media);
    checkOverlaps(track);
  }
  for (const { settings, values } of graphics) {
    for (const setting of settings) {
      const value = values[setting.id];
      if (value !== undefined) checkValue(setting, value);
    }
  }
}

function checkSizes({ sizes }: Project): void {
  if (sizes.length === 0) refuse("A project needs at least one size.");
  checkUnique([sizes]);
  for (const { id, width, height } of sizes) {
    if (!/^(?!\.)[A-Za-z0-9._-]{1,64}$/.test(id))
      refuse("The size has a name that cannot be used.");
    for (const side of [width, height]) {
      if (side < 16 || side > 8192 || side % 2 !== 0) {
        refuse("Width and height must be even numbers from 16 to 8192.");
      }
    }
  }
}

function checkUnique(lists: { id: string }[][]): void {
  for (const list of lists) {
    if (new Set(list.map(({ id }) => id)).size < list.length) {
      refuse("What you tried to add is already there.");
    }
  }
}

function checkItem({ file, kind, length, width, height }: MediaItem): void {
  if (!file.startsWith("media/") || !isSafePath(file)) {
    refuse("The file must be inside the project's media folder.");
  }
  if (kind !== "image" && length === 0) refuse("This file has no length.");
  if (width === 0 || height === 0) refuse("This file has no size.");
}

function checkClip(clip: Clip, kind: Track["kind"], media: MediaItem[]): void {
  const { source, start, length, trimStart, speedPercent, transitionIn } = clip;
  if (length === 0) refuse("The clip would have no length.");
  if (start + length > MOST) refuse("The clip ends too far along the timeline.");
  if (speedPercent < 10 || speedPercent > 1000) refuse("The speed must be from 10% to 1000%.");
  if (clip.volumePercent > 200) refuse("The volume must be from 0% to 200%.");
  if (clip.fadeIn + clip.fadeOut > length) refuse("The fades are longer than the clip.");
  if (transitionIn) {
    if (kind === "sound") refuse("Sound cannot have a transition. Use a fade.");
    if (transitionIn.length === 0 || transitionIn.length > length) {
      refuse("A transition must be at least one frame and no longer than its clip.");
    }
  }

  if (source.type === "graphic") {
    if (kind === "sound") refuse("A graphic cannot go on a sound track.");
    return;
  }
  const item = media.find(({ id }) => id === source.mediaId);
  if (!item) refuse("The file this clip uses is not in the project.");
  if (kind === "sound") {
    if (item.kind === "image" || !item.hasAudio) refuse("This file has no sound for a track.");
  } else if (item.kind === "audio") refuse("Sounds go on a sound track.");
  if (item.kind === "image" || item.length === undefined || item.length === null) return;
  // In hundredths of a frame, so that speed needs no rounding.
  if (trimStart * 100 + length * speedPercent > item.length * 100) {
    refuse("The clip would run past the end of its file.");
  }
}

function checkOverlaps({ clips }: Track): void {
  // Of the clips that began earlier: the one that ends last, and the next latest end.
  let latest: { start: number; end: number } | undefined;
  let nextEnd = 0;
  for (const { start, length, transitionIn } of clips.toSorted((a, b) => a.start - b.start)) {
    const end = start + length;
    const overlap = latest ? latest.end - start : -1;
    if (transitionIn && overlap < 0) refuse("A transition needs a clip just before it.");
    if (latest && overlap > 0) {
      const fits =
        transitionIn?.length === overlap &&
        nextEnd <= start &&
        latest.start < start &&
        latest.end <= end;
      if (!fits) refuse("The clips would overlap.");
    }
    if (latest && end <= latest.end) nextEnd = Math.max(nextEnd, end);
    else {
      nextEnd = latest?.end ?? 0;
      latest = { start, end };
    }
  }
}

function checkValue(setting: Setting, value: SettingValue): void {
  const wrongKind = "This is the wrong kind of value for this setting.";
  if (setting.type === "number") {
    if (typeof value !== "number") refuse(wrongKind);
    if (value < (setting.min ?? -Infinity) || value > (setting.max ?? Infinity)) {
      refuse("This number is outside what is allowed.");
    }
    return;
  }
  if (setting.type === "toggle") {
    if (typeof value !== "boolean") refuse(wrongKind);
    return;
  }
  if (typeof value !== "string") refuse(wrongKind);
  switch (setting.type) {
    case "text":
      // Counted as Rust counts: an emoji is one, where `length` says two.
      if ([...value].length > (setting.maxLength ?? Infinity)) refuse("This text is too long.");
      return;
    case "colour":
      if (!/^#([0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)) {
        refuse("A colour is written as #RRGGBB or #RRGGBBAA.");
      }
      return;
    case "choice":
      if (!setting.options.some((option) => option.value === value)) {
        refuse("This is not one of the choices.");
      }
      return;
    case "image":
      if (value !== "" && !isSafePath(value)) {
        refuse("The picture must be a file inside the project.");
      }
      return;
  }
}

/** A relative path that stays in its folder and names an ordinary file on Windows. */
function isSafePath(path: string): boolean {
  return path.split("/").every((part) => {
    const [stem = ""] = part.split(".");
    return (
      part !== "" &&
      !/[. ]$/.test(part) &&
      !/[\\:*?"<>|\p{Cc}]/u.test(part) &&
      !/^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9¹²³]) *$/i.test(stem)
    );
  });
}

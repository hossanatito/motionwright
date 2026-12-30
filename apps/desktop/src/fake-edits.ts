// Applies edits as `docs/agreements/project-format.md` describes them, for `fake-app.ts` only. The
// real work is Rust's. Both have to pass the cases in `docs/agreements/fixtures/edits.json`.
import { checkDocument, checkRequest, refuse } from "./fake-rules.ts";
import type { Clip, Edit, EditRequest, Graphic, MediaItem, Problem, Project } from "./real-app.ts";

export interface Document {
  project: Project;
  graphics: Graphic[];
}

/** The document after all the edits. Throws a sentence for the user if one is refused. */
export function applyEdits(document: Document, request: EditRequest): Document {
  checkRequest(request);
  const next = structuredClone(document);
  for (const edit of request.edits) applyEdit(next, edit);
  checkDocument(next);
  return next;
}

/** What the project rules find. */
export function findProblems({ project, graphics }: Document): Problem[] {
  return project.tracks.flatMap((track, t) =>
    track.clips.flatMap(({ source, trimStart, length, speedPercent }, c): Problem[] => {
      if (source.type !== "graphic") return [];
      const path = `tracks[${t}].clips[${c}]`;
      const graphic = graphics.find(({ id }) => id === source.graphicId);
      if (!graphic) return [{ path: `${path}.source`, message: "The graphic is missing." }];
      if (trimStart + (length * speedPercent) / 100 <= graphic.length) return [];
      const message = "The clip is longer than its graphic, which holds its last frame.";
      return [{ path: `${path}.length`, message }];
    }),
  );
}

const NO_PLACE = "There is no such place for a track.";

function applyEdit({ project, graphics }: Document, edit: Edit): void {
  const { tracks, media } = project;
  const findTrack = (id: string) => found(tracks.find((track) => track.id === id));
  const trackOf = (clipId: string) =>
    found(tracks.find((track) => track.clips.some((clip) => clip.id === clipId)));
  const findClip = (id: string) => found(trackOf(id).clips.find((clip) => clip.id === id));
  const findGraphic = (id: string) => found(graphics.find((graphic) => graphic.id === id));

  switch (edit.type) {
    case "renameProject":
      project.name = edit.name;
      return;
    case "setSizes":
      project.sizes = edit.sizes;
      return;
    case "addTrack": {
      if (edit.index > tracks.length) refuse(NO_PLACE);
      const { clips, ...track } = edit.track;
      const whole = { muted: false, hidden: false, ...track, clips: clips.map(wholeClip) };
      tracks.splice(edit.index, 0, whole);
      return;
    }
    case "removeTrack":
      remove(tracks, findTrack(edit.trackId));
      return;
    case "moveTrack": {
      const track = findTrack(edit.trackId);
      if (edit.index >= tracks.length) refuse(NO_PLACE);
      remove(tracks, track);
      tracks.splice(edit.index, 0, track);
      return;
    }
    case "updateTrack": {
      const { type: _, trackId, ...changes } = edit;
      Object.assign(findTrack(trackId), given(changes));
      return;
    }
    case "addMedia":
      media.push(given(edit.item) as MediaItem);
      return;
    case "removeMedia": {
      const item = found(media.find(({ id }) => id === edit.mediaId));
      checkUnused(item, project, graphics);
      remove(media, item);
      return;
    }
    case "addClip":
      findTrack(edit.trackId).clips.push(wholeClip(edit.clip));
      return;
    case "removeClip":
      remove(trackOf(edit.clipId).clips, findClip(edit.clipId));
      return;
    case "moveClip": {
      const clip = findClip(edit.clipId);
      remove(trackOf(edit.clipId).clips, clip);
      findTrack(edit.trackId).clips.push({ ...clip, start: edit.start });
      return;
    }
    case "trimClip": {
      const { start, length, trimStart } = edit;
      Object.assign(findClip(edit.clipId), { start, length, trimStart });
      return;
    }
    case "splitClip": {
      const clip = findClip(edit.clipId);
      trackOf(edit.clipId).clips.push(split(clip, edit.at, edit.newClipId));
      return;
    }
    case "updateClip": {
      const { type: _, clipId, ...changes } = edit;
      Object.assign(findClip(clipId), given(changes));
      return;
    }
    case "setTransition":
      findClip(edit.clipId).transitionIn = edit.transition;
      return;
    case "setClipGraphic": {
      const clip = findClip(edit.clipId);
      if (clip.source.type !== "graphic") refuse("This clip does not show a graphic.");
      clip.source = { type: "graphic", graphicId: edit.graphicId };
      return;
    }
    case "setGraphicValue": {
      const graphic = findGraphic(edit.graphicId);
      found(graphic.settings.find(({ id }) => id === edit.settingId));
      graphic.values[edit.settingId] = edit.value;
      graphic.editedByHand = [...new Set([...graphic.editedByHand, edit.settingId])].sort();
      return;
    }
    case "resetGraphicValue": {
      const graphic = findGraphic(edit.graphicId);
      found(graphic.settings.find(({ id }) => id === edit.settingId));
      delete graphic.values[edit.settingId];
      graphic.editedByHand = graphic.editedByHand.filter((id) => id !== edit.settingId);
      return;
    }
  }
}

/** Shortens `clip` to what comes before `at`, and gives back the rest as a new clip. */
function split(clip: Clip, at: number, newId: string): Clip {
  const { start, length, speedPercent, transitionIn } = clip;
  const first = at - start;
  if (first <= 0 || first >= length) refuse("A clip can only be split inside it.");
  const second: Clip = {
    ...clip,
    id: newId,
    start: at,
    length: length - first,
    trimStart: clip.trimStart + Math.floor((first * speedPercent) / 100),
    fadeIn: 0,
    fadeOut: Math.min(clip.fadeOut, length - first),
    transitionIn: null,
  };
  clip.length = first;
  clip.fadeIn = Math.min(clip.fadeIn, first);
  clip.fadeOut = 0;
  if (transitionIn) {
    clip.transitionIn = { ...transitionIn, length: Math.min(transitionIn.length, first) };
  }
  return second;
}

const STILL_USED = "This file is still used in the project.";

/** Refuses if a clip shows the file, or if a graphic that a clip or a transition uses names it. */
function checkUnused(item: MediaItem, project: Project, graphics: Graphic[]) {
  const clips = project.tracks.flatMap((track) => track.clips);
  const shown = new Set(
    clips.flatMap(({ source, transitionIn }) => [
      source.type === "graphic" ? source.graphicId : source.mediaId,
      transitionIn?.matte,
    ]),
  );
  // On Windows and macOS `media/Logo.png` and `media/logo.png` are one file.
  const isIt = (value: unknown) =>
    typeof value === "string" && value.toLowerCase() === item.file.toLowerCase();
  const names = ({ values, settings }: Graphic) =>
    [...Object.values(values), ...settings.map((setting) => setting.default)].some(isIt);
  if (shown.has(item.id)) refuse(`${STILL_USED} Delete its clips from the timeline first.`);
  if (graphics.some((graphic) => shown.has(graphic.id) && names(graphic))) {
    refuse(`${STILL_USED} A graphic shows it, so choose another picture there first.`);
  }
}

type LooseClip = Extract<Edit, { type: "addClip" }>["clip"];

function wholeClip(clip: LooseClip): Clip {
  return {
    trimStart: 0,
    speedPercent: 100,
    volumePercent: 100,
    fadeIn: 0,
    fadeOut: 0,
    fit: "cover",
    transitionIn: null,
    ...clip,
  };
}

/** The fields that say something. One that is `null` or left out changes nothing. */
function given<T extends object>(changes: T): Partial<T> {
  const said = Object.entries(changes).filter(([, value]) => value !== null && value !== undefined);
  return Object.fromEntries(said) as Partial<T>;
}

function remove<T>(list: T[], item: T): void {
  list.splice(list.indexOf(item), 1);
}

function found<T>(thing: T | undefined): T {
  return thing ?? refuse("What you tried to change is no longer there.");
}

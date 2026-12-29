// The project as it will be after some edits, so that it can be shown before the app has answered.
// The app decides what is allowed; an edit that cannot be done here, or that is in the project
// already, is passed over. What does not change stays the same object, so little is drawn again.
import type { Clip, Edit, Graphic, Project, Track } from "./types.ts";

export interface Content {
  project: Project;
  graphics: Graphic[];
}

/** The project after the edits, for whoever does not need its graphics. */
export function preview(project: Project, edits: readonly Edit[]): Project {
  return withEdits({ project, graphics: [] }, edits).project;
}

export function withEdits(before: Content, edits: readonly Edit[]): Content {
  return edits.reduce(withEdit, before);
}

function withEdit(before: Content, edit: Edit): Content {
  const { project, graphics } = before;
  const { tracks, media } = project;
  const withProject = (changes: Partial<Project>): Content => ({
    graphics,
    project: { ...project, ...changes },
  });
  const changeTrack = (trackId: string, how: (track: Track) => Track) =>
    withProject({ tracks: tracks.map((track) => (track.id === trackId ? how(track) : track)) });
  /** Puts other clips in the place of one, or none. */
  const changeClip = (clipId: string, how: (clip: Clip) => Clip | Clip[]) => {
    const track = tracks.find(({ clips }) => clips.some(({ id }) => id === clipId));
    if (!track) return before;
    const clips = track.clips.flatMap((clip) => (clip.id === clipId ? how(clip) : clip));
    return changeTrack(track.id, () => ({ ...track, clips }));
  };
  const allClips = () => tracks.flatMap(({ clips }) => clips);
  const changeValues = (graphicId: string, how: (graphic: Graphic) => Graphic) => ({
    project,
    graphics: graphics.map((graphic) => (graphic.id === graphicId ? how(graphic) : graphic)),
  });

  switch (edit.type) {
    case "renameProject":
      return withProject({ name: edit.name });
    case "setSizes":
      return withProject({ sizes: edit.sizes });
    case "addTrack": {
      if (tracks.some(({ id }) => id === edit.track.id)) return before;
      const { clips, ...track } = edit.track;
      const whole = { muted: false, hidden: false, ...track, clips: clips.map(wholeClip) };
      return withProject({ tracks: tracks.toSpliced(edit.index, 0, whole) });
    }
    case "removeTrack":
      return withProject({ tracks: tracks.filter(({ id }) => id !== edit.trackId) });
    case "moveTrack": {
      const track = tracks.find(({ id }) => id === edit.trackId);
      if (!track) return before;
      const others = tracks.filter((one) => one !== track);
      return withProject({ tracks: others.toSpliced(edit.index, 0, track) });
    }
    case "updateTrack": {
      const { type: _, trackId, ...changes } = edit;
      return changeTrack(trackId, (track) => ({ ...track, ...given(changes) }));
    }
    case "addMedia":
      if (media.some(({ id }) => id === edit.item.id)) return before;
      return withProject({ media: [...media, given(edit.item) as Project["media"][number]] });
    case "removeMedia":
      return withProject({ media: media.filter(({ id }) => id !== edit.mediaId) });
    case "addClip": {
      if (allClips().some(({ id }) => id === edit.clip.id)) return before;
      const clip = wholeClip(edit.clip);
      return changeTrack(edit.trackId, (track) => ({ ...track, clips: [...track.clips, clip] }));
    }
    case "removeClip":
      return changeClip(edit.clipId, () => []);
    case "moveClip": {
      const { clipId, trackId, start } = edit;
      const clip = allClips().find(({ id }) => id === clipId);
      if (!clip || !tracks.some(({ id }) => id === trackId)) return before;
      const moved = { ...clip, start };
      return withProject({
        tracks: tracks.map((track) => {
          const isFrom = track.clips.includes(clip);
          if (track.id === trackId) {
            const clips = isFrom
              ? track.clips.map((one) => (one === clip ? moved : one))
              : [...track.clips, moved];
            return { ...track, clips };
          }
          return isFrom ? { ...track, clips: track.clips.filter((one) => one !== clip) } : track;
        }),
      });
    }
    case "trimClip": {
      const { start, length, trimStart } = edit;
      return changeClip(edit.clipId, (clip) => ({ ...clip, start, length, trimStart }));
    }
    case "splitClip":
      if (allClips().some(({ id }) => id === edit.newClipId)) return before;
      return changeClip(edit.clipId, (clip) => split(clip, edit.at, edit.newClipId));
    case "updateClip": {
      const { type: _, clipId, ...changes } = edit;
      return changeClip(clipId, (clip) => ({ ...clip, ...given(changes) }));
    }
    case "setTransition":
      return changeClip(edit.clipId, (clip) => ({ ...clip, transitionIn: edit.transition }));
    case "setClipGraphic": {
      const { graphicId } = edit;
      return changeClip(edit.clipId, (clip) => ({
        ...clip,
        source: { type: "graphic", graphicId },
      }));
    }
    case "setGraphicValue": {
      const { settingId, value } = edit;
      return changeValues(edit.graphicId, (graphic) => ({
        ...graphic,
        values: { ...graphic.values, [settingId]: value },
        editedByHand: [...new Set([...graphic.editedByHand, settingId])].sort(),
      }));
    }
    case "resetGraphicValue": {
      const { settingId } = edit;
      return changeValues(edit.graphicId, (graphic) => {
        const { [settingId]: _, ...values } = graphic.values;
        const editedByHand = graphic.editedByHand.filter((id) => id !== settingId);
        return { ...graphic, values, editedByHand };
      });
    }
  }
}

function split(clip: Clip, at: number, newId: string): Clip[] {
  const { start, length, speedPercent, transitionIn } = clip;
  const first = at - start;
  if (first <= 0 || first >= length) return [clip];
  return [
    {
      ...clip,
      length: first,
      fadeIn: Math.min(clip.fadeIn, first),
      fadeOut: 0,
      transitionIn: transitionIn && {
        ...transitionIn,
        length: Math.min(transitionIn.length, first),
      },
    },
    {
      ...clip,
      ...{ id: newId, start: at, length: length - first },
      trimStart: clip.trimStart + Math.floor((first * speedPercent) / 100),
      ...{ fadeIn: 0, fadeOut: Math.min(clip.fadeOut, length - first), transitionIn: null },
    },
  ];
}

/** What may be left out gets its default. */
const wholeClip = (clip: Extract<Edit, { type: "addClip" }>["clip"]): Clip => ({
  ...{ trimStart: 0, speedPercent: 100, volumePercent: 100, fadeIn: 0, fadeOut: 0 },
  ...{ fit: "cover", transitionIn: null, ...clip },
});

/** The fields that say something. One that is `null` or left out changes nothing. */
function given<T extends object>(changes: T): { [Key in keyof T]?: NonNullable<T[Key]> } {
  const said = Object.entries(changes).filter(([, value]) => value !== null && value !== undefined);
  return Object.fromEntries(said) as { [Key in keyof T]?: NonNullable<T[Key]> };
}

// Projects for the tests in a browser.
import type {
  Clip,
  Graphic,
  MediaItem,
  ProjectState,
  Track,
} from "../../../apps/desktop/src/real-app.ts";

export const footage = (id: string, length: number, own: Partial<MediaItem> = {}): MediaItem => ({
  ...{ id, file: `media/${id}.mp4`, kind: "video", length, hasAudio: false },
  ...own,
});

export const music = (id: string, length: number): MediaItem => ({
  ...{ id, file: `media/${id}.wav`, kind: "audio", length, hasAudio: true },
});

export const graphic = (id: string, length: number): Graphic => ({
  ...{ formatVersion: 1, id, name: id, engine: { id: "hyperframes", version: "0.1.0" } },
  ...{ length, settings: [], values: {}, editedByHand: [] },
});

let made = 0;
export const clip = (of: MediaItem | Graphic, own: Partial<Clip> = {}): Clip => ({
  id: `clip-${made++}`,
  source:
    "engine" in of ? { type: "graphic", graphicId: of.id } : { type: "media", mediaId: of.id },
  ...{ start: 0, length: of.length ?? 0, trimStart: 0, speedPercent: 100, volumePercent: 100 },
  ...{ fadeIn: 0, fadeOut: 0, fit: "contain", transitionIn: null },
  ...own,
});

export const track = (kind: Track["kind"], ...clips: Clip[]): Track => ({
  ...{ id: `track-${made++}`, kind, name: kind, muted: false, hidden: false, clips },
});

export function project(
  size: { width: number; height: number },
  {
    media = [],
    graphics = [],
    tracks,
  }: { media?: MediaItem[]; graphics?: Graphic[]; tracks: Track[] },
): ProjectState {
  return {
    ...{ revision: 1, folder: "/project", graphics, problems: [], undo: null, redo: null },
    project: {
      ...{ formatVersion: 1, id: "project", name: "Project" },
      ...{ frameRate: { num: 30, den: 1 }, sizes: [{ id: "16x9", ...size }] },
      ...{ media, tracks },
    },
  } as unknown as ProjectState;
}

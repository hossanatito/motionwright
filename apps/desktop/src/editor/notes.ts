import type { Note } from "@motionwright/timeline-ui";
import type { ClipId, MediaId, ProjectState } from "../real-app.ts";
import type { State } from "../state.ts";

/** What a clip's graphic does when the clip is longer. It is worth knowing, but nothing is wrong. */
const HOLDS = "Stays on its last frame";

/** What the timeline says on its clips: what is wrong, or else what is still being made. */
export function notesFor({
  open,
  views,
  failures,
  clipProblems,
  copying,
}: Pick<State, "views" | "failures" | "clipProblems" | "copying"> & {
  open: ProjectState;
}): Record<ClipId, Note> {
  const notes: Record<ClipId, Note> = {};
  const { tracks } = open.project;
  for (const { path, message } of open.problems) {
    const [, track, clip, field] = /^tracks\[(\d+)\]\.clips\[(\d+)\](?:\.(\w+))?/.exec(path) ?? [];
    const id = tracks[Number(track)]?.clips[Number(clip)]?.id;
    if (id === undefined || notes[id]?.tone === "problem") continue;
    notes[id] =
      field === "length" ? { tone: "quiet", text: HOLDS } : { tone: "problem", text: message };
  }
  for (const { id, source } of tracks.flatMap(({ clips }) => clips)) {
    if (notes[id]?.tone === "problem") continue;
    const failure = source.type === "graphic" ? failures[source.graphicId] : undefined;
    const problem = failure ?? clipProblems[id];
    if (problem) notes[id] = { tone: "problem", text: problem };
    else if (copying.includes(id)) notes[id] = { tone: "quiet", text: "Making its own copy…" };
    else if (source.type === "media" && views[source.mediaId]?.preparing) {
      notes[id] = { tone: "quiet", text: "Getting ready…" };
    }
  }
  return notes;
}

/** The files that a clip shows but that are gone from the project's folder, and what is said. */
export function missingMedia(open: ProjectState): Map<MediaId, string> {
  const missing = new Map<MediaId, string>();
  for (const { path, message } of open.problems) {
    const [, track, clip] = /^tracks\[(\d+)\]\.clips\[(\d+)\]\.source$/.exec(path) ?? [];
    const source = open.project.tracks[Number(track)]?.clips[Number(clip)]?.source;
    if (source?.type === "media") missing.set(source.mediaId, message);
  }
  return missing;
}

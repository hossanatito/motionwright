import { Timeline, type TimelineHandle } from "@motionwright/timeline-ui";
import "@motionwright/timeline-ui/timeline.css";
import { type RefObject, useCallback, useEffect, useMemo, useState } from "react";
import type { Edit, Track } from "../real-app.ts";
import { newTrack, useEditor, useEditorState } from "../state.ts";
import { NameDialog } from "../ui/dialog.tsx";
import { Icon } from "../ui/icons.tsx";
import { MenuButton, type MenuItem } from "../ui/menu.tsx";
import { notesFor } from "./notes.ts";

export type TimelineRef = RefObject<TimelineHandle | null>;

/** The buttons that change clips, and the timeline under them. */
export function TimelinePanel({
  timeline,
  onSplit,
  onDelete,
  onOpen,
}: {
  timeline: TimelineRef;
  onSplit: () => void;
  onDelete: () => void;
  onOpen: (clipId: string) => void;
}) {
  const editor = useEditor();
  const open = useEditorState(({ open }) => open);
  const views = useEditorState(({ views }) => views);
  const failures = useEditorState(({ failures }) => failures);
  const clipProblems = useEditorState(({ clipProblems }) => clipProblems);
  const copying = useEditorState(({ copying }) => copying);
  const selection = useEditorState(({ selection }) => selection);
  const making = useEditorState(({ making }) => making);
  const hasTyped = useEditorState(({ typed }) => Object.keys(typed).length > 0);
  const [renaming, setRenaming] = useState<Track>();

  const notes = useMemo(
    () => (open ? notesFor({ open, views, failures, clipProblems, copying }) : {}),
    [open, views, failures, clipProblems, copying],
  );
  // A nudge that waits for more is sent before anything else is done.
  useEffect(() => editor.onSettle(() => timeline.current?.settle()), [editor, timeline]);
  const select = useCallback((clips: readonly string[]) => editor.select(clips), [editor]);
  if (!open) return null;

  const change = (label: string, ...edits: Edit[]) => void editor.edit(() => ({ label, edits }));
  return (
    <section className="timeline-panel" aria-label="Timeline and its buttons">
      <div className="tools" role="toolbar" aria-label="Change clips">
        <Tool
          name="Undo"
          icon="undo"
          keys="Ctrl+Z"
          detail={open.undo}
          isOff={!open.undo && !hasTyped}
          onClick={() => void editor.undo()}
        />
        <Tool
          name="Redo"
          icon="redo"
          keys="Ctrl+Y"
          detail={open.redo}
          isOff={!open.redo}
          onClick={() => void editor.redo()}
        />
        <hr />
        <Tool name="Split" icon="split" keys="S" isOff={isEmpty(open)} onClick={onSplit} />
        <Tool
          name="Delete"
          icon="bin"
          keys="Delete"
          isOff={selection.length === 0}
          onClick={onDelete}
        />
        <div className="space" />
        <Tool
          name="Zoom out"
          icon="zoomOut"
          keys="Ctrl+−"
          onClick={() => timeline.current?.zoom("out")}
        />
        <Tool
          name="Show the whole video"
          icon="fit"
          keys="Ctrl+0"
          onClick={() => timeline.current?.zoom("fit")}
        />
        <Tool
          name="Zoom in"
          icon="zoomIn"
          keys="Ctrl++"
          onClick={() => timeline.current?.zoom("in")}
        />
      </div>
      <Timeline
        ref={timeline}
        state={open}
        views={views}
        notes={notes}
        selection={selection}
        onSelect={select}
        waiting={making}
        clock={editor.playhead}
        onEdit={(make) => editor.edit(({ project }) => make(project))}
        onOpen={onOpen}
        onSay={(text) => editor.say(text)}
        trackActions={(track) => (
          <TrackActions
            track={track}
            tracks={open.project.tracks}
            change={change}
            onAdd={(index) => {
              const added = newTrack(open, track.kind);
              change("Add track", { type: "addTrack", index, track: added });
            }}
            onRename={() => setRenaming(track)}
          />
        )}
      />
      {renaming && (
        <NameDialog
          title="Rename track"
          name={renaming.name}
          onName={(name) =>
            change("Rename track", { type: "updateTrack", trackId: renaming.id, name })
          }
          onClose={() => setRenaming(undefined)}
        />
      )}
    </section>
  );
}

const isEmpty = ({ project }: { project: { tracks: Track[] } }) =>
  project.tracks.every(({ clips }) => clips.length === 0);

function Tool({
  name,
  icon,
  keys,
  detail,
  isOff = false,
  onClick,
}: {
  name: string;
  icon: Parameters<typeof Icon>[0]["name"];
  keys: string;
  /** What exactly it would do now. */
  detail?: string | null;
  isOff?: boolean;
  onClick: () => void;
}) {
  return (
    // It keeps the focus when it can do nothing any more, so `disabled` would be wrong.
    <button
      type="button"
      className="icon-button"
      aria-label={detail ? `${name}: ${detail}` : name}
      aria-disabled={isOff}
      title={`${detail ? `${name}: ${detail}` : name} (${keys})`}
      onClick={() => !isOff && onClick()}
    >
      <Icon name={icon} />
    </button>
  );
}

function TrackActions({
  track,
  tracks,
  change,
  onAdd,
  onRename,
}: {
  track: Track;
  tracks: Track[];
  change: (label: string, ...edits: Edit[]) => void;
  onAdd: (index: number) => void;
  onRename: () => void;
}) {
  const { id: trackId, kind, name, muted, hidden } = track;
  const index = tracks.indexOf(track);
  const mute = () =>
    change(muted ? "Turn sound on" : "Turn sound off", {
      type: "updateTrack",
      trackId,
      muted: !muted,
    });
  const hide = () =>
    change(hidden ? "Show track" : "Hide track", {
      type: "updateTrack",
      trackId,
      hidden: !hidden,
    });
  const isLast = tracks.filter((one) => one.kind === kind).length === 1;
  const items: MenuItem[] = [
    ...(kind === "sound" ? [] : [{ label: hidden ? "Show" : "Hide", run: hide }]),
    ...(kind === "graphics"
      ? []
      : [{ label: muted ? "Turn sound on" : "Turn sound off", run: mute }]),
    { label: "Rename", run: onRename },
    { label: "Add a track above", run: () => onAdd(index + 1) },
    {
      label: "Move up",
      isOff: index === tracks.length - 1,
      run: () => change("Move track", { type: "moveTrack", trackId, index: index + 1 }),
    },
    {
      label: "Move down",
      isOff: index === 0,
      run: () => change("Move track", { type: "moveTrack", trackId, index: index - 1 }),
    },
    {
      label: track.clips.length > 0 ? "Remove, with its clips" : "Remove",
      isOff: isLast,
      run: () =>
        change(
          "Remove track",
          ...track.clips.map(({ id: clipId }): Edit => ({ type: "removeClip", clipId })),
          { type: "removeTrack", trackId },
        ),
    },
  ];
  return (
    <span className="track-actions">
      {hidden && (
        <button
          type="button"
          className="icon-button is-on"
          aria-label={`Show ${name}`}
          title="Hidden. Show it again"
          onClick={hide}
        >
          <Icon name="hidden" size={16} />
        </button>
      )}
      {muted && kind !== "graphics" && (
        <button
          type="button"
          className="icon-button is-on"
          aria-label={`Turn the sound of ${name} on`}
          title="Its sound is off. Turn it on again"
          onClick={mute}
        >
          <Icon name="muted" size={16} />
        </button>
      )}
      <MenuButton label={`${name}, more`} className="icon-button is-more" items={items}>
        <Icon name="more" size={16} />
      </MenuButton>
    </span>
  );
}

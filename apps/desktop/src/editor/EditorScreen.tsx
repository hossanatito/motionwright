import {
  canSplit,
  deleteClips,
  endOf,
  endOfProject,
  findClip,
  moveClips,
  splitAt,
  type TimelineHandle,
  trimEnd,
  trimStart,
} from "@motionwright/timeline-ui";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { Inspector } from "../inspector/Inspector.tsx";
import { GraphicList } from "../media/GraphicList.tsx";
import { MediaList } from "../media/MediaList.tsx";
import type { ClipId } from "../real-app.ts";
import { type Editor, useEditor } from "../state.ts";
import { HelperProblem, Notices } from "../ui/notices.tsx";
import { useMedia } from "../ui/use-media.ts";
import { KeysDialog } from "./KeysDialog.tsx";
import { type Command, commandFor, isTaken } from "./keys.ts";
import { StagePanel } from "./StagePanel.tsx";
import { TimelinePanel, type TimelineRef } from "./TimelinePanel.tsx";
import { TopBar } from "./TopBar.tsx";
import "../media/media.css";
import "./editor.css";

/** Below this, there is room for one panel at the side. */
const NARROW = "(max-width: 1079px)";

export function EditorScreen() {
  const editor = useEditor();
  const timeline = useRef<TimelineHandle>(null);
  const settings = useRef<HTMLElement>(null);
  const [hasKeys, setHasKeys] = useState(false);
  const isNarrow = useMedia(NARROW);
  const [tab, setTab] = useState<Tab>("media");
  const [isSideOpen, setIsSideOpen] = useState(true);

  const openSettings = useCallback(
    (clipId: ClipId) => {
      editor.select([clipId]);
      setTab("settings");
      setIsSideOpen(true);
      // The settings of this clip are there once the window is drawn again.
      requestAnimationFrame(() => {
        const first = "input, select, button, textarea";
        settings.current?.querySelector<HTMLElement>(first)?.focus();
      });
    },
    [editor],
  );
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape" && settings.current?.contains(event.target as Node)) {
        const [clip] = editor.state.selection;
        if (clip) timeline.current?.focus(clip);
        return;
      }
      if (isTaken(event.target, event.key)) return;
      const command = commandFor(event);
      if (!command) return;
      event.preventDefault();
      if (command.do === "keys") setHasKeys(true);
      else run(command, editor, timeline, openSettings);
    };
    // Before the listeners of the window itself, which keep the browser's own keys out.
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [editor, openSettings]);

  const library = {
    media: { name: "Media", content: <MediaList timeline={timeline} /> },
    graphics: { name: "Graphics", content: <GraphicList timeline={timeline} /> },
  };
  const inspector = (
    <section ref={settings} className="inspector" aria-label="Settings">
      <Inspector />
    </section>
  );
  return (
    <div className={`editor${isNarrow && !isSideOpen ? " is-folded" : ""}`}>
      <TopBar
        onKeys={() => setHasKeys(true)}
        side={
          isNarrow ? { isOpen: isSideOpen, onToggle: () => setIsSideOpen(!isSideOpen) } : undefined
        }
      />
      {(!isNarrow || isSideOpen) && (
        <Tabs
          tabs={
            isNarrow ? { ...library, settings: { name: "Settings", content: inspector } } : library
          }
          tab={isNarrow || tab !== "settings" ? tab : "media"}
          onTab={setTab}
        />
      )}
      <StagePanel />
      {!isNarrow && inspector}
      <TimelinePanel
        timeline={timeline}
        onSplit={() => split(editor)}
        onDelete={() => void remove(editor, timeline)}
        onOpen={openSettings}
      />
      <div className="editor-notices">
        <HelperProblem />
        <Notices />
      </div>
      {hasKeys && <KeysDialog onClose={() => setHasKeys(false)} />}
    </div>
  );
}

type Tab = "media" | "graphics" | "settings";

function Tabs({
  tabs,
  tab: chosen,
  onTab,
}: {
  tabs: Partial<Record<Tab, { name: string; content: ReactNode }>>;
  tab: Tab;
  onTab: (tab: Tab) => void;
}) {
  const id = useId();
  const all = Object.entries(tabs) as [Tab, { name: string; content: ReactNode }][];
  const goTo = (at: number) => {
    const next = all.at(at % all.length)?.[0];
    if (!next) return;
    onTab(next);
    document.getElementById(`${id}-${next}`)?.focus();
  };
  return (
    <aside className="library" aria-label="Media and graphics">
      <div className="tabs" role="tablist" aria-label="Media and graphics">
        {all.map(([tab, { name }], n) => (
          <button
            key={tab}
            id={`${id}-${tab}`}
            type="button"
            role="tab"
            aria-selected={tab === chosen}
            aria-controls={`${id}-panel`}
            tabIndex={tab === chosen ? 0 : -1}
            onClick={() => onTab(tab)}
            onKeyDown={(event) => {
              const by = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
              if (by === undefined || event.ctrlKey || event.altKey) return;
              event.preventDefault();
              goTo(n + by);
            }}
          >
            {name}
          </button>
        ))}
      </div>
      <div
        id={`${id}-panel`}
        className="tab-panel"
        role="tabpanel"
        aria-labelledby={`${id}-${chosen}`}
      >
        {tabs[chosen]?.content}
      </div>
    </aside>
  );
}

// ---- What the keys and buttons do ----

/** Does what a key asks for. */
function run(
  command: Exclude<Command, { do: "keys" }>,
  editor: Editor,
  timeline: TimelineRef,
  onOpen: (clipId: ClipId) => void,
) {
  // Nudges that follow each other are one change. Everything else comes after them.
  if (command.do !== "nudge") editor.letGo();
  const { open, selection } = editor.state;
  const { playhead } = editor;
  if (!open) return;
  const { project } = open;
  const [chosen] = selection;
  const { frame } = playhead;
  switch (command.do) {
    case "play":
      return playhead.toggle();
    case "step":
      playhead.pause();
      return playhead.seek(frame + command.frames);
    case "start":
      return playhead.seek(0);
    case "end":
      return playhead.seek(endOfProject(project));
    case "split":
      return split(editor);
    case "delete":
      return void remove(editor, timeline);
    case "undo":
      return void editor.undo();
    case "redo":
      return void editor.redo();
    case "zoomIn":
      return timeline.current?.zoom("in");
    case "zoomOut":
      return timeline.current?.zoom("out");
    case "zoomToFit":
      return timeline.current?.zoom("fit");
    case "go":
      return timeline.current?.step(command.direction, command.isMore);
    case "nudge":
      return timeline.current?.nudge(command.frames, command.tracksUp);
    case "startHere":
      if (chosen) void editor.edit(({ project }) => trimStart(project, chosen, frame));
      return;
    case "endHere":
      if (chosen) void editor.edit(({ project }) => trimEnd(project, chosen, frame));
      return;
    case "moveHere":
      return void editor.edit(({ project }) => {
        const first = Math.min(
          ...selection.map((id) => findClip(project, id)?.clip.start ?? Infinity),
        );
        return Number.isFinite(first) ? moveClips(project, selection, frame - first) : undefined;
      });
    case "selectAll":
      return editor.select(project.tracks.flatMap(({ clips }) => clips.map(({ id }) => id)));
    case "open":
      if (chosen) onOpen(chosen);
      return;
    case "leave":
      return editor.select([]);
  }
}

/**
 * Splits the chosen clips at the playhead. If it is in none of them, the clips on their tracks
 * count, so that several cuts can be made one after the other. If none is chosen, the only clip
 * that is there does.
 */
function split(editor: Editor) {
  editor.letGo();
  const { open, selection } = editor.state;
  if (!open) return;
  const { frame } = editor.playhead;
  const under = open.project.tracks.flatMap((track) =>
    track.clips
      .filter((clip) => canSplit({ track, clip }, frame))
      .map(({ id }) => ({ id, isBeside: track.clips.some(({ id }) => selection.includes(id)) })),
  );
  const chosen = [
    under.filter(({ id }) => selection.includes(id)),
    under.filter(({ isBeside }) => isBeside),
    under.length === 1 ? under : [],
  ].find((clips) => clips.length > 0);
  if (!chosen) {
    editor.tell(
      under.length > 1
        ? "Several clips lie under the playhead. Choose the one to split."
        : "To split a clip, first put the playhead inside it.",
      true,
    );
    return;
  }
  const ids = chosen.map(({ id }) => id);
  void editor.edit(({ project }) => splitAt(project, ids, frame));
}

/** Deletes the chosen clips. Those who use the keyboard go on from the gap that is left. */
async function remove(editor: Editor, timeline: TimelineRef) {
  editor.letGo();
  const { open, selection } = editor.state;
  const first = selection
    .flatMap((id) => (open ? (findClip(open.project, id) ?? []) : []))
    .toSorted((a, b) => a.clip.start - b.clip.start)[0];
  if (!first) return;
  const isInTimeline = document.activeElement?.closest(".tl") !== null;
  const isDone = await editor.edit(({ project }) => deleteClips(project, selection));
  if (!isDone) return;
  editor.say(selection.length === 1 ? "Clip deleted" : `${selection.length} clips deleted`);
  const { track, clip } = first;
  const middle = Math.floor((clip.start + endOf(clip)) / 2);
  if (isInTimeline) requestAnimationFrame(() => timeline.current?.focusNear(track.id, middle));
}

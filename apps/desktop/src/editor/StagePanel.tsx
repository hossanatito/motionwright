import { createStage, type Stage } from "@motionwright/preview-clock";
import { endOfProject, timecode } from "@motionwright/timeline-ui";
import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useEditor, useEditorState } from "../state.ts";
import { Icon } from "../ui/icons.tsx";
import { useFrame, useIsPlaying } from "./playhead.ts";

/** The picture, and the buttons that play it. */
export function StagePanel() {
  const editor = useEditor();
  const open = useEditorState(({ open }) => open);
  const element = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState<Stage>();

  // The stage has to be closed while it is still in the window. Once it is taken out, it can no longer
  // end a graphic that hangs.
  useLayoutEffect(() => {
    if (!element.current) return;
    const made = createStage(element.current, editor.app);
    const release = editor.showOn(made);
    setStage(made);
    return () => {
      release();
      made.close();
    };
  }, [editor]);
  // The app draws the graphics, so the stage goes by what the app has.
  const answered = useEditorState(({ answered }) => answered);
  useEffect(() => {
    if (stage && answered) stage.setProject(answered);
  }, [stage, answered]);

  if (!open) return null;
  const { project } = open;
  const [size = { width: 1920, height: 1080 }] = project.sizes;
  const isEmpty = project.tracks.every(({ clips }) => clips.length === 0);
  return (
    <main className="stage-panel" aria-label="Preview">
      <div className="stage-room">
        <div className="stage" style={{ "--ratio": size.width / size.height } as CSSProperties}>
          <div ref={element} className="stage-picture" />
          {isEmpty && (
            <p className="stage-empty">
              {project.media.length === 0
                ? "Import your footage, or add a graphic, and your video starts here."
                : "Add a file or a graphic to the timeline, and it is shown here."}
            </p>
          )}
        </div>
      </div>
      <Transport />
    </main>
  );
}

function Transport() {
  const editor = useEditor();
  const { playhead } = editor;
  const isPlaying = useIsPlaying();
  const frame = useFrame();
  const project = useEditorState(({ open }) => open?.project);
  if (!project) return null;
  const end = endOfProject(project);
  const { frameRate } = project;
  return (
    <div className="transport">
      <button
        type="button"
        className="icon-button"
        aria-label="To the start"
        aria-keyshortcuts="Home"
        title="To the start (Home)"
        onClick={() => playhead.seek(0)}
      >
        <Icon name="start" />
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label={isPlaying ? "Pause" : "Play"}
        aria-keyshortcuts="Space"
        title={isPlaying ? "Pause (Space)" : "Play (Space)"}
        onClick={() => playhead.toggle()}
      >
        <Icon name={isPlaying ? "pause" : "play"} size={22} />
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label="To the end"
        aria-keyshortcuts="End"
        title="To the end (End)"
        onClick={() => playhead.seek(end)}
      >
        <Icon name="end" />
      </button>
      <div className="time numbers">
        <b title="Where the playhead is: minutes, seconds and frames">
          {timecode(frame, frameRate)}
        </b>
        <span className="time-total" title="How long the video is">
          {timecode(end, frameRate)}
        </span>
      </div>
    </div>
  );
}

import { clock } from "@motionwright/timeline-ui";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import type { TimelineRef } from "../editor/TimelinePanel.tsx";
import type { FrameRate, GraphicTemplate } from "../real-app.ts";
import { useEditor, useEditorState } from "../state.ts";
import { useDragToTimeline } from "./drag.tsx";

/** The graphics that can be added. */
export function GraphicList({ timeline }: { timeline: TimelineRef }) {
  const editor = useEditor();
  const rate = useEditorState(({ open }) => open?.project.frameRate);
  const [templates, setTemplates] = useState<GraphicTemplate[]>();
  const [problem, setProblem] = useState<string>();
  const load = useCallback(async () => {
    setProblem(undefined);
    try {
      setTemplates(await editor.app.graphicTemplates());
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "The graphics could not be listed.");
    }
  }, [editor]);
  useEffect(() => void load(), [load]);

  if (problem) {
    return (
      <div className="media-hint" role="alert">
        <p>{problem}</p>
        <button type="button" className="button" onClick={() => void load()}>
          Try again
        </button>
      </div>
    );
  }
  if (!rate || !templates) return null;
  return (
    <>
      <p className="quiet media-hint">
        Click one to put it at the playhead, or drag it to the timeline.
      </p>
      <ul className="media">
        {templates.map((template) => (
          <GraphicRow
            key={`${template.engine} ${template.id}`}
            template={template}
            rate={rate}
            timeline={timeline}
          />
        ))}
      </ul>
    </>
  );
}

function GraphicRow({
  template,
  rate,
  timeline,
}: {
  template: GraphicTemplate;
  rate: FrameRate;
  timeline: TimelineRef;
}) {
  const editor = useEditor();
  const making = useEditorState(
    ({ making }) => making.filter(({ name }) => name === template.name).length,
  );
  const length = Math.max(1, Math.round((template.seconds * rate.num) / rate.den));
  const { handlers, ghost, isEndOfDrag } = useDragToTimeline(
    timeline,
    { name: template.name, kinds: ["graphics"], length },
    (place) => void editor.addGraphic(template, place),
  );
  return (
    <li>
      <button
        type="button"
        className="graphic"
        {...handlers}
        onClick={() => !isEndOfDrag() && void editor.addGraphic(template)}
      >
        <span className="thumbnail is-graphic">
          <svg viewBox="0 0 66 37" aria-hidden="true">
            {SKETCHES[template.id] ?? SKETCHES["opening-title"]}
          </svg>
        </span>
        <span className="media-name">
          <span>{template.name}</span>
          {making > 0 && <small>Making it…</small>}
        </span>
        <em className="numbers">{clock(length, rate)}</em>
      </button>
      {ghost}
    </li>
  );
}

/** Where the words of each graphic stand in the picture. */
const SKETCHES: Record<string, ReactNode> = {
  "opening-title": <path d="M7 9h34v6H7zM7 19h22v2.5H7z" fill="#eef0fa" />,
  "name-label": (
    <>
      <path d="M5 22h30v11H5z" fill="#33405f" />
      <path d="M8 25h20v3H8zM8 29.5h13v1.5H8z" fill="#eef0fa" />
    </>
  ),
  "call-out": (
    <>
      <path d="M36 6h25v10H36z" fill="#ffd27d" />
      <path d="M39 9.5h19v3H39z" fill="#33405f" />
    </>
  ),
  "end-card": (
    <>
      <circle cx="33" cy="11" r="4" fill="#ffd27d" />
      <path d="M18 19h30v5H18zM24 28h18v2H24z" fill="#eef0fa" />
    </>
  ),
};

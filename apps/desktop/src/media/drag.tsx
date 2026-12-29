import type { Dragged } from "@motionwright/timeline-ui";
import { type PointerEvent, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { TimelineRef } from "../editor/TimelinePanel.tsx";

const DRAG_FROM = 5;

/**
 * Lets a thing be dragged onto the timeline with the pointer. The browser's own drag and drop does
 * not work here, because the app takes files that are dropped on the window.
 */
export function useDragToTimeline(
  timeline: TimelineRef,
  thing: Dragged,
  onDrop: (place: { trackId: string; start: number }) => void,
) {
  const [at, setAt] = useState<{ x: number; y: number }>();
  const start = useRef<{ x: number; y: number }>(undefined);
  /** The click that ends a drag is not one on the thing. */
  const wasDragged = useRef(false);

  const isDragging = at !== undefined;
  useEffect(() => {
    if (!isDragging) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      start.current = undefined;
      setAt(undefined);
      timeline.current?.hover(undefined, 0, 0);
    };
    addEventListener("keydown", onKey, { capture: true });
    return () => removeEventListener("keydown", onKey, { capture: true });
  }, [isDragging, timeline]);

  const end = (event: PointerEvent, isDropped: boolean) => {
    if (!start.current) return;
    start.current = undefined;
    if (!at) return;
    const place = timeline.current?.hover(thing, event.clientX, event.clientY);
    timeline.current?.hover(undefined, 0, 0);
    setAt(undefined);
    if (isDropped && place) onDrop(place);
  };
  return {
    /** For the thing itself. */
    handlers: {
      onPointerDown(event: PointerEvent<HTMLElement>) {
        wasDragged.current = false;
        const { button, currentTarget, clientX: x, clientY: y } = event;
        const pressed = (event.target as Element).closest("button");
        if (button !== 0 || (pressed && pressed !== currentTarget)) return;
        // At once, because a quick hand has left the row before the next event.
        currentTarget.setPointerCapture(event.pointerId);
        start.current = { x, y };
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        const from = start.current;
        if (!from) return;
        const { clientX: x, clientY: y } = event;
        if (!at) {
          if (Math.hypot(x - from.x, y - from.y) < DRAG_FROM) return;
          wasDragged.current = true;
        }
        setAt({ x, y });
        timeline.current?.hover(thing, x, y);
      },
      onPointerUp: (event: PointerEvent) => end(event, true),
      onPointerCancel: (event: PointerEvent) => end(event, false),
    },
    /** Whether the click that comes now only ends a drag. */
    isEndOfDrag: () => wasDragged.current,
    /** What follows the pointer. */
    ghost:
      at &&
      createPortal(
        <div className="drag-label" style={{ left: at.x + 12, top: at.y + 12 }} aria-hidden="true">
          <bdi>{thing.name}</bdi>
        </div>,
        document.body,
      ),
  };
}

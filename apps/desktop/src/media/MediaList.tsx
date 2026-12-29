import { clock, lengthOf, loadPeaks, trackKindFor } from "@motionwright/timeline-ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { missingMedia } from "../editor/notes.ts";
import type { TimelineRef } from "../editor/TimelinePanel.tsx";
import type { FrameRate, MediaItem, MediaView } from "../real-app.ts";
import { type Import, nameOf, useEditor, useEditorState } from "../state.ts";
import { useKeptFocus } from "../ui/focus.ts";
import { Icon } from "../ui/icons.tsx";
import { useDragToTimeline } from "./drag.tsx";

/** The files of the project, and those that are on their way. */
export function MediaList({ timeline }: { timeline: TimelineRef }) {
  const editor = useEditor();
  const open = useEditorState(({ open }) => open);
  const views = useEditorState(({ views }) => views);
  const imports = useEditorState(({ imports }) => imports);
  const added = useEditorState(({ added }) => added);
  const element = useRef<HTMLDivElement>(null);
  useKeptFocus(element);
  const missing = useMemo(() => (open ? missingMedia(open) : new Map()), [open]);
  if (!open) return null;
  const { media, frameRate } = open.project;
  const isPreparing = imports.some(({ state }) => state === "preparing");
  return (
    <div ref={element}>
      <button type="button" className="import" onClick={() => void editor.chooseFiles()}>
        <Icon name="plus" />
        Import files
      </button>
      {imports.length > 0 && (
        <ul className="imports" aria-label="Files being imported">
          {imports.map((one) => (
            <ImportRow key={one.importId} change={one} />
          ))}
        </ul>
      )}
      {isPreparing && (
        <p className="quiet media-hint">
          A lighter copy is made for smooth editing. It can take as long as the video itself. You
          can go on working.
        </p>
      )}
      {media.length === 0 && imports.length === 0 && (
        <p className="quiet media-hint">
          Bring in video, sound and pictures. You can also drop files anywhere on this window.
        </p>
      )}
      {media.length > 0 && (
        <ul className="media" aria-label="Files in this project">
          {media.map((item) => (
            <MediaRow
              key={item.id}
              item={item}
              rate={frameRate}
              view={views[item.id]}
              isNew={added.includes(item.id)}
              problem={missing.get(item.id)}
              timeline={timeline}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function ImportRow({ change }: { change: Import }) {
  const editor = useEditor();
  const { importId, name } = change;
  const isOver = change.state === "failed" || change.state === "cancelled";
  return (
    <li className={change.state === "failed" ? "is-problem" : ""}>
      <div>
        <bdi title={name}>{name}</bdi>
        {isOver && (
          <button
            type="button"
            className="icon-button"
            aria-label={`Close the message about ${name}`}
            title="Close"
            onClick={() => editor.forgetImport(importId)}
          >
            <Icon name="close" size={14} />
          </button>
        )}
      </div>
      {(change.state === "copying" || change.state === "preparing") && (
        <>
          <span className="quiet numbers">
            {change.state === "copying" ? "Copying" : "Preparing"} {percent(change.share)}
          </span>
          <progress aria-label={`Import of ${name}`} max={1} value={change.share} />
        </>
      )}
      {change.state === "failed" && <p>{change.reason}</p>}
      {change.state === "cancelled" && <p className="quiet">Cancelled. Nothing was imported.</p>}
    </li>
  );
}

const percent = (share: number) => `${Math.round(share * 100)}%`;

function MediaRow({
  item,
  rate,
  view,
  isNew,
  problem,
  timeline,
}: {
  item: MediaItem;
  rate: FrameRate;
  view: MediaView | undefined;
  isNew: boolean;
  problem: string | undefined;
  timeline: TimelineRef;
}) {
  const editor = useEditor();
  const name = nameOf(item);
  const { handlers, ghost } = useDragToTimeline(
    timeline,
    { name, kinds: [trackKindFor(item)], length: lengthOf(item, rate) },
    (place) => void editor.addMedia(item, place),
  );
  const note =
    (problem && "Missing") ?? (view?.preparing ? "Getting ready…" : isNew ? "New" : undefined);
  return (
    // The buttons in it do the same as the gestures on it.
    <li
      {...handlers}
      onDoubleClick={() => void editor.addMedia(item)}
      title={problem ?? name}
      className={problem ? "is-problem" : ""}
    >
      <Thumbnail item={item} view={view} />
      <span className="media-name">
        <bdi>{name}</bdi>
        {note && <small>{note}</small>}
      </span>
      <em className="numbers">{item.length ? clock(item.length, rate) : ""}</em>
      <span className="media-actions">
        <button
          type="button"
          className="icon-button"
          aria-label={`Add ${name} to the timeline`}
          title="Add to the timeline"
          onClick={() => void editor.addMedia(item)}
        >
          <Icon name="plus" size={16} />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label={`Remove ${name} from the project`}
          title="Remove from the project"
          onClick={() =>
            void editor.edit(() => ({
              label: `Remove ${name}`,
              edits: [{ type: "removeMedia", mediaId: item.id }],
            }))
          }
        >
          <Icon name="bin" size={16} />
        </button>
      </span>
      {ghost}
    </li>
  );
}

const [THUMB_WIDTH, THUMB_HEIGHT] = [66, 37];

function Thumbnail({ item, view }: { item: MediaItem; view: MediaView | undefined }) {
  const { strip, pictureUrl, peaksUrl } = view ?? {};
  if (item.kind === "audio") {
    return <span className="thumbnail is-sound">{peaksUrl && <SmallWave url={peaksUrl} />}</span>;
  }
  if (strip) {
    // The first picture of the strip, as large as fills the place.
    const by = Math.max(THUMB_WIDTH / strip.width, THUMB_HEIGHT / strip.height);
    return (
      <span className="thumbnail">
        <span
          className="first-picture"
          style={{
            width: strip.width,
            height: strip.height,
            backgroundImage: `url(${JSON.stringify(strip.url)})`,
            transform: `translate(-50%, -50%) scale(${by})`,
          }}
        />
      </span>
    );
  }
  return (
    <span className="thumbnail">
      {pictureUrl ? <img src={pictureUrl} alt="" draggable={false} /> : null}
    </span>
  );
}

const BARS = 40;

/** The whole sound, in a few bars. */
function SmallWave({ url }: { url: string }) {
  const [bars, setBars] = useState<number[]>([]);
  useEffect(() => {
    let isWanted = true;
    loadPeaks(url).then(
      (peaks) => {
        const each = peaks.length / BARS;
        const next = Array.from({ length: BARS }, (_, n) => {
          const part = peaks.subarray(Math.floor(n * each), Math.ceil((n + 1) * each));
          return part.reduce((sum, one) => sum + one, 0) / (part.length || 1) / 255;
        });
        // The loudest part fills the place, so that a soft sound has a shape too.
        const loudest = Math.max(...next, 0.01);
        if (isWanted) setBars(next.map((bar) => bar / loudest));
      },
      () => {
        // The place stays plain. If the file is missing, the row says so.
      },
    );
    return () => {
      isWanted = false;
    };
  }, [url]);
  const path = bars.map((bar, n) => `M${n + 0.5} ${10 - bar * 9 - 0.4}V${10 + bar * 9 + 0.4}`);
  return (
    <svg viewBox={`0 0 ${BARS} 20`} preserveAspectRatio="none" aria-hidden="true">
      <path d={path.join("")} stroke="currentColor" strokeWidth="0.55" />
    </svg>
  );
}

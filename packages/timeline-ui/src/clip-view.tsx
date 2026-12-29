import { memo, useEffect, useRef } from "react";
import { loadPeaks, loadPicture, stripTiles, waveBars } from "./drawing.ts";
import { timecode } from "./time.ts";
import type { Clip, FrameRate, Graphic, MediaItem, MediaView, Track } from "./types.ts";

/** Something to say on a clip: that it is being prepared, or what is wrong with it. */
export interface Note {
  tone: "quiet" | "problem";
  text: string;
}

/** What the timeline shows of a clip's source. */
export type Face =
  | { type: "graphic"; words: string; name: string }
  | { type: "video" | "image" | "audio"; name: string }
  | { type: "missing"; name: string };

/** A graphic's own words: its first setting that has any. */
export function wordsOf({ name, settings, values }: Graphic): string {
  for (const setting of settings) {
    if (setting.type !== "text") continue;
    const words = String(values[setting.id] ?? setting.default).trim();
    if (words) return words;
  }
  return name;
}

export function faceOf(
  { source }: Clip,
  graphics: ReadonlyMap<string, Graphic>,
  media: ReadonlyMap<string, MediaItem>,
): Face {
  if (source.type === "graphic") {
    const graphic = graphics.get(source.graphicId);
    return graphic
      ? { type: "graphic", words: wordsOf(graphic), name: graphic.name }
      : { type: "missing", name: "Missing graphic" };
  }
  const item = media.get(source.mediaId);
  if (!item) return { type: "missing", name: "Missing file" };
  return { type: item.kind, name: item.file.split("/").at(-1) ?? item.file };
}

const isSame = (a: Face, b: Face) =>
  a.type === b.type &&
  a.name === b.name &&
  (a.type !== "graphic" || b.type !== "graphic" || a.words === b.words);

export interface ClipViewProps {
  clip: Clip;
  face: Face;
  trackName: string;
  trackKind: Track["kind"];
  height: number;
  rate: FrameRate;
  mediaLength: number | undefined;
  view: MediaView | undefined;
  note: Note | undefined;
  /** What there is room for. */
  detail: Detail;
  /**
   * The zoom that the pictures and waves are drawn for. While the user zooms it stays behind, and
   * what is drawn is stretched. The place and width of the clip follow `--frame` at once.
   */
  pixelsPerFrame: number;
  /** The part of the clip to draw, in pixels from its left edge at that zoom. */
  from: number;
  to: number;
  isSelected: boolean;
  isHeld: boolean;
  /** Whether the Tab key stops at this clip. */
  isStop: boolean;
}

/** The space between a clip and the one that touches it. */
const APART = 2;
/** What is narrower than this shows neither words nor pictures. */
const [LEAST_FOR_WORDS, LEAST_FOR_PICTURES] = [26, 8];

export type Detail = "none" | "pictures" | "words";

/** What a clip shows at a width in pixels. It says little, so that zooming seldom changes it. */
export function detailOf(size: number): Detail {
  const width = size - APART;
  if (width < LEAST_FOR_PICTURES) return "none";
  return width < LEAST_FOR_WORDS ? "pictures" : "words";
}

/** A number of frames as a width, which follows the zoom without being worked out again. */
export const inFrames = (frames: number) => `calc(var(--frame) * ${frames})`;

export const ClipView = memo(
  function ClipView(props: ClipViewProps) {
    const { clip, face, note, detail, rate, trackName, isSelected, isStop } = props;
    const hasWords = detail === "words";
    const type = face.type === "image" ? "video" : face.type;
    const name = face.type === "graphic" ? `${face.words}, ${face.name}` : face.name;
    const from = timecode(clip.start, rate);
    const to = timecode(clip.start + clip.length, rate);
    return (
      // biome-ignore lint/a11y/useSemanticElements: a table cannot be laid out along a time line
      <div
        role="gridcell"
        aria-label={`${name}, ${from} to ${to}, ${trackName}${note ? `. ${note.text}` : ""}`}
        aria-selected={isSelected}
        tabIndex={isStop ? 0 : -1}
        className={`tl-clip tl-${type}${props.isHeld ? " is-held" : ""}`}
        data-clip={clip.id}
        data-tone={note?.tone}
        title={note?.text}
        style={{
          left: inFrames(clip.start),
          width: `max(2px, ${inFrames(clip.length)} - ${APART}px)`,
        }}
      >
        {detail !== "none" && <Drawing {...props} />}
        {hasWords && face.type === "graphic" && (
          <>
            <b dir="auto">{face.words}</b>
            <span dir="auto">{note ? <NoteText note={note} /> : face.name}</span>
          </>
        )}
        {hasWords && face.type !== "graphic" && (
          <span className="tl-name">
            <bdi>{face.name}</bdi>
            {note && <NoteText note={note} />}
          </span>
        )}
        <i className="tl-edge" data-edge="start" />
        <i className="tl-edge" data-edge="end" />
      </div>
    );
  },
  (a, b) => {
    const { face: faceA, ...restA } = a;
    const { face: faceB, ...restB } = b;
    return (
      isSame(faceA, faceB) &&
      (Object.keys(restA) as (keyof typeof restA)[]).every((key) => restA[key] === restB[key])
    );
  },
);

const NoteText = ({ note }: { note: Note }) => (
  <em className="tl-note">
    {note.tone === "problem" && (
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
        <path d="M6 1 11.4 10.8H.6Z" fill="currentColor" />
        <path d="M6 4.5v3M6 8.8v.6" stroke="#1f1f1f" strokeWidth="1.3" />
      </svg>
    )}
    {note.text}
  </em>
);

/** The waves on a sound, below its name. */
const [WAVE_TOP, WAVE_BOTTOM] = [19, 3];
const WAVE_COLOUR = "#9cc4ab";
/** In high contrast, a colour of our own might not show on the system's background. */
const waveColour = () =>
  globalThis.matchMedia?.("(forced-colors: active)").matches ? "CanvasText" : WAVE_COLOUR;
const [BAR, BAR_WITH_SPACE] = [1.5, 2.4];

function Drawing(props: ClipViewProps) {
  const { clip, face, height, rate, mediaLength, view, pixelsPerFrame, from } = props;
  const canvas = useRef<HTMLCanvasElement>(null);
  const to = Math.min(props.to, clip.length * pixelsPerFrame - APART);
  const shown = Math.max(0, to - from);
  const isSound = face.type === "audio" || (face.type === "video" && props.trackKind === "sound");
  const strip = isSound ? null : (view?.strip ?? null);
  const picture = isSound ? null : (view?.pictureUrl ?? null);
  const peaksUrl = isSound ? (view?.peaksUrl ?? null) : null;
  // Not the objects themselves: what the app answers with is all new, and mostly says the same.
  const { trimStart, speedPercent } = clip;
  const { num, den } = rate;

  useEffect(() => {
    let isWanted = shown > 0;
    const draw = (paint: (context: CanvasRenderingContext2D) => void) => {
      const element = canvas.current;
      const context = isWanted ? element?.getContext("2d") : null;
      if (!element || !context) return;
      const scale = devicePixelRatio || 1;
      element.width = Math.ceil(shown * scale);
      element.height = Math.ceil(height * scale);
      context.setTransform(scale, 0, 0, scale, -from * scale, 0);
      paint(context);
    };
    const ignore = () => {
      // The clip stays plain. If its file is missing, the project says so.
    };
    const source = { trimStart, speedPercent } as Clip;
    if (strip) {
      loadPicture(strip.url).then((image) => {
        const columns = Math.max(1, Math.floor(image.naturalWidth / strip.width));
        const rows = Math.max(1, Math.round(image.naturalHeight / strip.height));
        const made = Math.ceil((mediaLength ?? Infinity) / strip.everyFrames);
        const plan = { columns, count: Math.max(1, Math.min(columns * rows, made)) };
        const tileWidth = (strip.width * height) / strip.height;
        draw((context) => {
          for (const tile of stripTiles(source, strip, plan, pixelsPerFrame, height, from, to)) {
            context.drawImage(
              image,
              ...([tile.sourceX, tile.sourceY, strip.width, strip.height] as const),
              ...([tile.x, 0, tileWidth, height] as const),
            );
          }
        });
      }, ignore);
    } else if (picture) {
      loadPicture(picture).then((image) => {
        const tileWidth = Math.max(8, (image.naturalWidth * height) / (image.naturalHeight || 1));
        draw((context) => {
          for (let x = Math.floor(from / tileWidth) * tileWidth; x < to; x += tileWidth) {
            context.drawImage(image, x, 0, tileWidth, height);
          }
        });
      }, ignore);
    } else if (peaksUrl) {
      loadPeaks(peaksUrl).then((peaks) => {
        const bars = waveBars(
          source,
          { num, den },
          peaks,
          pixelsPerFrame,
          BAR_WITH_SPACE,
          from,
          to,
        );
        const room = height - WAVE_TOP - WAVE_BOTTOM;
        const first = Math.floor(from / BAR_WITH_SPACE);
        draw((context) => {
          context.fillStyle = waveColour();
          for (const [n, bar] of bars.entries()) {
            const tall = Math.max(1, bar * room);
            context.fillRect((first + n) * BAR_WITH_SPACE, WAVE_TOP + (room - tall) / 2, BAR, tall);
          }
        });
      }, ignore);
    }
    return () => {
      isWanted = false;
    };
  }, [
    strip,
    picture,
    peaksUrl,
    trimStart,
    speedPercent,
    mediaLength,
    num,
    den,
    pixelsPerFrame,
    height,
    from,
    to,
    shown,
  ]);

  if (!strip && !picture && !peaksUrl) return null;
  const [start, size] = [from / pixelsPerFrame, shown / pixelsPerFrame];
  return <canvas ref={canvas} style={{ left: inFrames(start), width: inFrames(size), height }} />;
}

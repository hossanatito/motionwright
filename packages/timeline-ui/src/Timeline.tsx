import {
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { ClipView, detailOf, faceOf, inFrames, type Note } from "./clip-view.tsx";
import {
  closeGap,
  endOf,
  endOfProject,
  findClip,
  gapsOf,
  moveClips,
  nearestStart,
  planMove,
  snap,
  snapPoints,
  type Taken,
  trimEnd,
  trimStart,
} from "./edits.ts";
import { drawPlain, type PlainRow } from "./plain.ts";
import { preview } from "./preview.ts";
import { ticks, timecode } from "./time.ts";
import type {
  ClipId,
  EditRequest,
  MediaId,
  MediaView,
  Project,
  ProjectState,
  Track,
  TrackId,
} from "./types.ts";

/** The clock that the timeline follows, and that it sets when the user clicks on the ruler. */
export interface TimelineClock {
  readonly frame: number;
  readonly isPlaying: boolean;
  onChange(listener: () => void): () => void;
  seek(frame: number): void;
}

export interface TimelineProps {
  /** The project as the user sees it: a change is in it as soon as it has been sent. */
  state: ProjectState;
  views: Readonly<Record<MediaId, MediaView>>;
  notes: Readonly<Record<ClipId, Note>>;
  selection: readonly ClipId[];
  onSelect(clips: readonly ClipId[]): void;
  /** Clips that are still being made, and the places that are kept for them. */
  waiting: readonly (Taken & { id: string; name: string })[];
  clock: TimelineClock;
  /** Sends a change. The answer says whether it was made. */
  onEdit(make: (project: Project) => EditRequest | undefined): Promise<boolean>;
  /** Tells whether a change is held back that has not been sent. */
  onHold(isHolding: boolean): void;
  /** The user wants to change what a clip is like. */
  onOpen(clip: ClipId): void;
  /** Lets a screen reader say what has happened. */
  onSay(text: string): void;
  /** What stands beside a track's name. */
  trackActions?(track: Track): ReactNode;
  ref?: Ref<TimelineHandle>;
}

export type Direction = "left" | "right" | "up" | "down";

/** What the rest of the window can ask of the timeline. */
export interface TimelineHandle {
  zoom(how: "in" | "out" | "fit"): void;
  /**
   * Selects the next clip or gap in a direction, and puts the focus on it. With `isMore`, the
   * clips that are selected stay so.
   */
  step(direction: Direction, isMore?: boolean): void;
  /** Moves the selected clips. Moves that follow each other quickly are sent as one. */
  nudge(by: number, tracksUp?: number): void;
  /** Sends a nudge that waits for more. */
  settle(): void;
  focus(clip: ClipId): void;
  /**
   * Shows where something that is dragged over the timeline would land. The answer is that place,
   * or nothing when it is not over the timeline.
   */
  hover(
    thing: Dragged | undefined,
    x: number,
    y: number,
  ): { trackId: TrackId; start: number } | undefined;
}

export interface Dragged {
  name: string;
  /** The kinds of track it can go on, the best one first. */
  kinds: readonly Track["kind"][];
  length: number;
}

/** The width of the track names, the ruler's height, and those of the tracks. */
const HEAD = 112;
const RULER = 26;
const ROW = { graphics: 54, footage: 62, sound: 46 };
/** What a clip leaves free of its row, above and below, with the line under it. */
const ROW_FREE = 5;
/** What is drawn changes only each time the timeline has been scrolled this far. */
const STEP = 400;
const NEAREST = 24;
/** A new project shows this many seconds. */
const SECONDS_AT_FIRST = 25;
const DRAG_FROM = 3;
const [EDGE_ZONE, EDGE_SPEED] = [36, 14];
const QUIET = 400;
/** The user has stopped zooming when the zoom has stayed the same for this many milliseconds. */
const ZOOM_REST = 200;
/** With more clips than this in view, one plain picture stands for them while the user zooms. */
const MOST_PLACED = 40;

/** A change that is shown before it is sent. */
interface Held {
  make(project: Project): EditRequest | undefined;
  clips: readonly ClipId[];
  /** Where a line is drawn, because an edge snaps there. */
  guide?: number | undefined;
  /** It is in the project that the timeline is given, so it must not be shown on top of that. */
  isSent?: boolean;
}

type Gesture =
  | { type: "scrub" }
  | {
      type: "move" | "start" | "end";
      clipId: ClipId;
      clips: readonly ClipId[];
      /** Where the pointer went down, in frames and in rows from the top. */
      frame: number;
      row: number;
      x: number;
      y: number;
      hasMoved: boolean;
      /** The clip was selected already, so a click selects it alone. */
      wasSelected: boolean;
      points: number[];
      /** Worked out once for as long as the project stays the same. */
      plan: { project: Project; move: ReturnType<typeof planMove> };
    };

/** A clip or a gap that the keyboard can go to. */
type Stop = { trackId: TrackId; start: number; end: number; clip?: ClipId };
const nameOfStop = (stop: Stop) => stop.clip ?? `gap:${stop.trackId}:${stop.start}`;

function stopsOf(track: Track): Stop[] {
  return [
    ...track.clips.map((clip) => ({
      ...{ trackId: track.id, start: clip.start, end: endOf(clip), clip: clip.id },
    })),
    ...gapsOf(track.clips).map((gap) => ({ trackId: track.id, ...gap })),
  ].sort((a, b) => a.start - b.start);
}

export function Timeline(props: TimelineProps) {
  const { state, views, notes, selection, waiting, clock, trackActions } = props;
  const { project, graphics, folder } = state;
  const rate = project.frameRate;

  const scroller = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  /** The part of the content in view, in pixels from frame 0. Kept so that nothing is measured. */
  const seen = useRef({ left: 0, width: 1200 });
  const [width, setWidth] = useState(1200);
  const [range, setRange] = useState({ from: -STEP, to: 1200 + STEP });
  /** The width and the range that were set last, drawn or not. */
  const asked = useRef({ ...range, width });
  const [zoom, setZoom] = useState<number>();
  /** How wide the content has to be so that the zoom could be scrolled to its place. */
  const [room, setRoom] = useState(0);
  /** How often the whole video was asked for, which can be so already. */
  const [fits, setFits] = useState(0);
  const [held, showHeld] = useState<Held>();
  /** The same, for the end of a gesture that comes before it is drawn. */
  const newest = useRef<Held>(undefined);
  const setHeld = useCallback((next: Held | undefined) => {
    newest.current = next;
    showHeld(next);
  }, []);
  const [ghost, setGhost] = useState<(Taken & { name: string }) | undefined>();
  const [stop, setStop] = useState<string>();
  const gesture = useRef<Gesture>(undefined);
  /** The newest props, for what happens outside of drawing. */
  const latest = useRef(props);
  latest.current = props;

  // ---- What is shown ----

  const end = endOfProject(project);
  const fitting =
    width / Math.max(end * (SECONDS_AT_FIRST / 24), (SECONDS_AT_FIRST * rate.num) / rate.den);
  /** Until the user zooms, the whole video is in view. */
  const pixelsPerFrame = zoom ?? fitting;
  const scale = useRef(pixelsPerFrame);
  scale.current = pixelsPerFrame;
  // Another project starts in full view again.
  const [shownFolder, setShownFolder] = useState(folder);
  if (shownFolder !== folder) {
    setShownFolder(folder);
    setZoom(undefined);
    setRoom(0);
    setHeld(undefined);
    setStop(undefined);
  }

  const shown = useMemo(() => {
    const request = held?.isSent ? undefined : held?.make(project);
    return request ? preview(project, request.edits) : project;
  }, [project, held]);
  const rows = useMemo(() => shown.tracks.toReversed(), [shown]);
  const graphicsById = useMemo(() => new Map(graphics.map((one) => [one.id, one])), [graphics]);
  const mediaById = useMemo(
    () => new Map(project.media.map((one) => [one.id, one])),
    [project.media],
  );
  const selected = useMemo(() => new Set(selection), [selection]);
  const heldClips = useMemo(() => new Set(held?.clips), [held]);
  const shownEnd = shown === project ? end : endOfProject(shown);
  const contentWidth = Math.max(
    shownEnd * pixelsPerFrame <= width ? width : shownEnd * pixelsPerFrame + width / 4,
    room,
  );
  /** Where the Tab key stops: the clip that was used last, or else the first one there is. */
  const tabStop = useMemo(() => {
    const names = new Set(rows.flatMap((track) => stopsOf(track).map(nameOfStop)));
    if (stop !== undefined && names.has(stop)) return stop;
    return (
      selection.find((id) => names.has(id)) ?? rows.find(({ clips }) => clips[0])?.clips[0]?.id
    );
  }, [rows, stop, selection]);

  // ---- Scrolling and zooming ----

  /** Where the timeline has to be scrolled to once it is drawn at its new zoom. */
  const scrollAfter = useRef<number>(undefined);
  /** Draws the picture that stands for the clips, while there is one. */
  const paintPlain = useRef<() => void>(undefined);
  const look = useCallback(() => {
    const element = scroller.current;
    // What is scrolled to is about to change together with the zoom.
    if (!element || scrollAfter.current !== undefined) return;
    // A browser scrolls to whole pixels. What it leaves out is kept, because the rests of many
    // small steps would add up.
    const { left } = seen.current;
    const isThere = Math.abs(element.scrollLeft - left) < 1;
    const next = {
      left: isThere ? left : element.scrollLeft,
      width: Math.max(1, element.clientWidth - HEAD),
    };
    seen.current = next;
    paintPlain.current?.();
    const from = Math.floor(next.left / STEP) * STEP - STEP;
    const to = Math.ceil((next.left + next.width) / STEP) * STEP + STEP;
    // Compared here, because React would draw once more only to find that nothing is new.
    const before = asked.current;
    if (before.width !== next.width) setWidth(next.width);
    if (before.from !== from || before.to !== to) setRange({ from, to });
    asked.current = { from, to, width: next.width };
  }, []);
  useLayoutEffect(() => {
    look();
    if (typeof ResizeObserver === "undefined" || !scroller.current) return;
    const observer = new ResizeObserver(look);
    observer.observe(scroller.current);
    return () => observer.disconnect();
  }, [look]);

  /** The frame that was under the pointer when the user began to pinch, and what came of it. */
  const pinch = useRef<{ frame: number; x: number; left: number; time: number }>(undefined);
  const zoomTo = useCallback((next: number | undefined, pointer?: number) => {
    const { left, width } = seen.current;
    const before = scale.current;
    if (next === undefined) {
      scrollAfter.current = 0;
      setZoom(undefined);
      setRoom(0);
      setFits((before) => before + 1);
      return;
    }
    const { state, clock } = latest.current;
    const { project } = state;
    const all =
      width / Math.max(1, endOfProject(project), project.frameRate.num / project.frameRate.den);
    const bounded = Math.max(Math.min(all / 2, before), Math.min(NEAREST, next));
    const playhead = clock.frame * before - left;
    // The place under the pointer stays where it is, or else the playhead, or else the middle.
    const x = pointer ?? (playhead >= 0 && playhead <= width ? playhead : width / 2);
    let from = { frame: (left + x) / before, x };
    if (pointer !== undefined) {
      const last = pinch.current;
      const time = performance.now();
      const isSame =
        last &&
        time - last.time < ZOOM_REST &&
        Math.abs(pointer - last.x) <= DRAG_FROM &&
        // Nothing else has scrolled the timeline meanwhile.
        left === last.left;
      // All of a gesture goes by where it began. What one step cannot reach, a later one can.
      if (isSame) from = last;
      pinch.current = { ...from, time, left: Math.max(0, from.frame * bounded - from.x) };
    }
    // At the largest or the smallest zoom nothing is drawn anew, so nothing may be left to do.
    if (bounded === before) return;
    scrollAfter.current = Math.max(0, from.frame * bounded - from.x);
    setRoom(Math.ceil(scrollAfter.current + width));
    scale.current = bounded;
    seen.current = { left: scrollAfter.current, width };
    setZoom(bounded);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: it follows each change of the zoom
  useLayoutEffect(() => {
    if (scrollAfter.current !== undefined && scroller.current) {
      scroller.current.scrollLeft = scrollAfter.current;
      scrollAfter.current = undefined;
    }
    look();
  }, [pixelsPerFrame, contentWidth, fits, look]);

  /** What the pictures and waves are drawn for. It follows once the user has stopped zooming. */
  const [drawn, setDrawn] = useState({ pixelsPerFrame, range });
  const isZooming = drawn.pixelsPerFrame !== pixelsPerFrame;
  const newestRange = useRef(range);
  newestRange.current = range;
  /** Ends the time in which the clips stay behind the zoom, for what needs them in their places. */
  const catchUp = useCallback(() => {
    setDrawn((now) =>
      now.pixelsPerFrame === scale.current
        ? now
        : { pixelsPerFrame: scale.current, range: newestRange.current },
    );
  }, []);
  useEffect(() => {
    if (!isZooming) {
      setDrawn((now) => (now.range === range ? now : { pixelsPerFrame, range }));
      return;
    }
    const timer = setTimeout(() => setDrawn({ pixelsPerFrame, range }), ZOOM_REST);
    return () => clearTimeout(timer);
  }, [isZooming, pixelsPerFrame, range]);

  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    // React listens to the wheel in a way that cannot keep the page from being zoomed.
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const x = event.clientX - element.getBoundingClientRect().left - HEAD;
        const by = Math.max(-100, Math.min(100, event.deltaY));
        zoomTo(scale.current * 1.004 ** -by, Math.max(0, x));
      } else if (event.shiftKey && event.deltaX === 0) {
        event.preventDefault();
        element.scrollLeft += event.deltaY;
      }
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [zoomTo]);

  // ---- The playhead ----

  useLayoutEffect(() => {
    const follow = () => {
      const x = clock.frame * scale.current;
      if (head.current) head.current.style.transform = `translateX(${x}px)`;
      const element = scroller.current;
      const { left, width } = seen.current;
      if (!element || gesture.current || (x >= left && x <= left + width)) return;
      element.scrollLeft = Math.max(0, x - (x < left && !clock.isPlaying ? width / 2 : 40));
      seen.current = { left: element.scrollLeft, width };
    };
    if (head.current) {
      head.current.style.transform = `translateX(${clock.frame * pixelsPerFrame}px)`;
    }
    return clock.onChange(follow);
  }, [clock, pixelsPerFrame]);

  // ---- Focus and the keyboard ----

  const wantsFocus = useRef(false);
  const goTo = useCallback(
    (next: Stop, isMore = false) => {
      const name = nameOfStop(next);
      wantsFocus.current = true;
      catchUp();
      setStop(name);
      const { selection, onSelect } = latest.current;
      const others = isMore ? selection.filter((id) => id !== next.clip) : [];
      onSelect(next.clip ? [...others, next.clip] : others);
      const element = scroller.current;
      if (!element) return;
      const { left, width } = seen.current;
      const [from, to] = [next.start * scale.current, next.end * scale.current];
      if (from < left || (to > left + width && from > left + width / 2)) {
        element.scrollLeft = Math.max(0, from - 40);
        look();
      }
    },
    [look, catchUp],
  );
  useEffect(() => {
    if (!wantsFocus.current || stop === undefined) return;
    const target = scroller.current?.querySelector<HTMLElement>(
      `[data-clip="${CSS.escape(stop)}"], [data-gap="${CSS.escape(stop)}"]`,
    );
    if (!target) return;
    wantsFocus.current = false;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  });

  /** The clip, the gap or the track's button that had the focus last. */
  const focused = useRef<{ element: Element; name: string | undefined; row: number }>(undefined);
  const rowsBefore = useRef(rows);
  // When it goes away, for example because it is deleted or undone, the focus goes to what is
  // there now: a gap, or the nearest clip.
  useEffect(() => {
    const before = rowsBefore.current;
    rowsBefore.current = rows;
    const had = focused.current;
    if (!had || had.element.isConnected || document.activeElement !== document.body) return;
    // While a clip is dragged, it can come and go on every track.
    if (gesture.current) return;
    focused.current = undefined;
    if (wantsFocus.current) return;
    const find = (tracks: Track[]) =>
      tracks.flatMap(stopsOf).find((one) => nameOfStop(one) === had.name);
    if (find(rows)) {
      // It is only on another track now.
      wantsFocus.current = true;
      setStop(had.name);
      return;
    }
    const was = find(before);
    const track = rows.find(({ id }) => id === was?.trackId);
    if (was && track) {
      const middle = Math.floor((was.start + was.end) / 2);
      const stops = stopsOf(track);
      const next =
        stops.find((one) => one.start <= middle && middle < one.end) ??
        stops.toSorted((a, b) => away(a, middle) - away(b, middle))[0];
      if (next) {
        goTo(next);
        return;
      }
    }
    if (had.name !== undefined) {
      // An empty timeline still takes the keys, such as the one that plays.
      scroller.current?.focus({ preventScroll: true });
      return;
    }
    const buttons = scroller.current?.querySelectorAll<HTMLElement>("[data-row] .tl-head button");
    const last = Math.min(had.row, rows.length - 1);
    const button = [...(buttons ?? [])].findLast((one) => rowOf(one) <= last);
    (button ?? scroller.current)?.focus({ preventScroll: true });
  });

  const send = useCallback(
    async (change: Held) => {
      const { state, onEdit, onSay } = latest.current;
      const { project } = state;
      const request = change.make(project);
      change.isSent = true;
      setHeld(undefined);
      // What is refused is told by whoever refuses it.
      if (!request || !(await onEdit(change.make))) return;
      const moved = findClip(latest.current.state.project, change.clips[0] ?? "");
      if (moved) {
        const from = timecode(moved.clip.start, project.frameRate);
        const to = timecode(endOf(moved.clip), project.frameRate);
        onSay(`${request.label}: ${from} to ${to}, ${moved.track.name}`);
      }
    },
    [setHeld],
  );

  const nudged = useRef<{ clips: readonly ClipId[]; by: number; up: number; timer: number }>(
    undefined,
  );
  const settle = useCallback(() => {
    const nudge = nudged.current;
    if (!nudge) return;
    clearTimeout(nudge.timer);
    nudged.current = undefined;
    if (newest.current) void send(newest.current);
    latest.current.onHold(false);
  }, [send]);
  useEffect(
    () => () => {
      if (!nudged.current) return;
      clearTimeout(nudged.current.timer);
      latest.current.onHold(false);
    },
    [],
  );

  useImperativeHandle(props.ref, (): TimelineHandle => {
    const now = () => latest.current.state.project;
    return {
      zoom(how) {
        if (how === "fit") zoomTo(undefined);
        else zoomTo(scale.current * (how === "in" ? 1.5 : 1 / 1.5));
      },
      step(direction, isMore) {
        const tracks = now()
          .tracks.toReversed()
          .filter(({ clips }) => clips.length > 0);
        const all = tracks.map(stopsOf);
        const { selection, clock } = latest.current;
        const focused = document.activeElement?.closest<HTMLElement>("[data-clip], [data-gap]");
        const name = focused?.dataset.gap ?? focused?.dataset.clip ?? selection.at(-1);
        const row = all.findIndex((stops) => stops.some((one) => nameOfStop(one) === name));
        const near = (stops: Stop[] | undefined, frame: number) =>
          stops
            ?.filter(({ clip }) => clip)
            .toSorted((a, b) => away(a, frame) - away(b, frame))
            .at(0);
        const stops = all[row];
        const at = stops?.findIndex((one) => nameOfStop(one) === name) ?? -1;
        const current = stops?.[at];
        let next: Stop | undefined;
        if (!stops || !current) next = near(all[0], clock.frame);
        else if (direction === "left") next = stops[at - 1];
        else if (direction === "right") next = stops[at + 1];
        else {
          next = near(all[row + (direction === "up" ? -1 : 1)], (current.start + current.end) / 2);
        }
        const target = next ?? current;
        if (target) goTo(target, isMore);
      },
      nudge(by, tracksUp = 0) {
        const { selection } = latest.current;
        const before = nudged.current?.clips === selection ? nudged.current : undefined;
        if (nudged.current && !before) settle();
        clearTimeout(before?.timer);
        const project = now();
        const first = findClip(project, selection[0] ?? "");
        if (!first) return;
        const up = (before?.up ?? 0) + tracksUp;
        const make = (now: Project) => moveClips(now, selection, (before?.by ?? 0) + by, up);
        // Where the clips really go counts, so that pushing against another clip adds nothing.
        const request = make(project);
        const moved = findClip(preview(project, request?.edits ?? []), first.clip.id) ?? first;
        const index = (one: typeof first) =>
          project.tracks.findIndex(({ id }) => id === one.track.id);
        nudged.current = {
          clips: selection,
          by: moved.clip.start - first.clip.start,
          up: index(moved) - index(first),
          timer: window.setTimeout(settle, QUIET),
        };
        const { by: whole, up: tracks } = nudged.current;
        setHeld({ clips: selection, make: (now) => moveClips(now, selection, whole, tracks) });
        if (!before) latest.current.onHold(true);
        setStop(first.clip.id);
        if (tracksUp !== 0) wantsFocus.current = true;
      },
      settle,
      focus(clip) {
        const found = findClip(now(), clip);
        if (found)
          goTo({ trackId: found.track.id, start: found.clip.start, end: endOf(found.clip), clip });
      },
      hover(thing, x, y) {
        const element = scroller.current;
        const box = element?.getBoundingClientRect();
        const isOver = box && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
        if (!thing || !element || !isOver) {
          setGhost(undefined);
          return undefined;
        }
        const { waiting, clock } = latest.current;
        const { tracks } = now();
        const over = tracks[tracks.length - 1 - rowAt(tracks, y - box.top + element.scrollTop)];
        const track =
          over && thing.kinds.includes(over.kind)
            ? over
            : tracks.findLast(({ kind }) => kind === thing.kinds[0]);
        if (!track) {
          setGhost(undefined);
          return undefined;
        }
        const wanted = Math.max(0, (x - box.left - HEAD + element.scrollLeft) / scale.current);
        const points = snapPoints(now(), [], clock.frame);
        const near = snap(
          [Math.round(wanted), Math.round(wanted) + thing.length],
          points,
          scale.current,
        );
        const taken = [...track.clips, ...waiting.filter((one) => one.trackId === track.id)];
        const start = nearestStart(taken, Math.round(wanted) + (near?.by ?? 0), thing.length);
        setGhost({ trackId: track.id, start, length: thing.length, name: thing.name });
        return { trackId: track.id, start };
      },
    };
  }, [goTo, setHeld, settle, zoomTo]);

  // ---- The pointer ----

  /** The frame and the row under the pointer. */
  const placeOf = useCallback((x: number, y: number) => {
    const element = scroller.current;
    const box = element?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const { tracks } = latest.current.state.project;
    const frame = (x - box.left - HEAD + (element?.scrollLeft ?? 0)) / scale.current;
    return { frame, row: rowAt(tracks, y - box.top + (element?.scrollTop ?? 0)) };
  }, []);

  const pointer = useRef({ x: 0, y: 0, isFree: false });
  const follow = useCallback(() => {
    const now = gesture.current;
    if (!now) return;
    const { x, y, isFree } = pointer.current;
    const { frame, row } = placeOf(x, y);
    const { clock, state } = latest.current;
    if (now.type === "scrub") {
      clock.seek(Math.max(0, Math.round(frame)));
      return;
    }
    if (!now.hasMoved) {
      if (Math.abs(x - now.x) < DRAG_FROM && Math.abs(y - now.y) < DRAG_FROM) return;
      now.hasMoved = true;
    }
    if (now.plan.project !== state.project) {
      now.plan = { project: state.project, move: planMove(state.project, now.clips) };
      now.points = snapPoints(state.project, now.clips, clock.frame);
    }
    const found = findClip(state.project, now.clipId);
    if (!found) return;
    const by = Math.round(frame - now.frame);
    const { clip } = found;
    if (now.type === "move") {
      const edges = [clip.start + by, endOf(clip) + by];
      const near = isFree ? undefined : snap(edges, now.points, scale.current);
      const [step, up] = [by + (near?.by ?? 0), now.row - row];
      const landed = findClip(
        preview(state.project, now.plan.move(step, up)?.edits ?? []),
        clip.id,
      )?.clip;
      const guide = landed?.start === clip.start + step ? near?.at : undefined;
      const { clips } = now;
      setHeld({ clips, guide, make: (project) => moveClips(project, clips, step, up) });
      return;
    }
    const isStart = now.type === "start";
    const edge = (isStart ? clip.start : endOf(clip)) + by;
    const near = isFree ? undefined : snap([edge], now.points, scale.current);
    const at = near?.at ?? edge;
    const trim = isStart ? trimStart : trimEnd;
    const landed = findClip(
      preview(state.project, trim(state.project, clip.id, at)?.edits ?? []),
      clip.id,
    );
    const landedAt = landed && (isStart ? landed.clip.start : endOf(landed.clip));
    setHeld({
      clips: [clip.id],
      guide: landedAt === near?.at ? near?.at : undefined,
      make: (project) => trim(project, clip.id, at),
    });
  }, [placeOf, setHeld]);

  /** Scrolls by itself while a clip is held near the left or right end. */
  const scrolling = useRef(0);
  const scrollOn = useCallback(() => {
    scrolling.current = 0;
    const element = scroller.current;
    if (!gesture.current || !element) return;
    const box = element.getBoundingClientRect();
    const { x } = pointer.current;
    const before = element.scrollLeft;
    if (x > box.right - EDGE_ZONE) element.scrollLeft += EDGE_SPEED;
    else if (x < box.left + HEAD + EDGE_ZONE / 2) element.scrollLeft -= EDGE_SPEED;
    if (element.scrollLeft === before) return;
    follow();
    scrolling.current = requestAnimationFrame(scrollOn);
  }, [follow]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    let target = event.target as HTMLElement;
    if (isPlain) {
      // The clips take their places now, and only then can it be told which one was meant.
      flushSync(catchUp);
      target = (document.elementFromPoint?.(event.clientX, event.clientY) as HTMLElement) ?? target;
    }
    if (event.button !== 0 || target.closest("button, .tl-head, input")) return;
    settle();
    const { clientX: x, clientY: y } = event;
    const { frame, row } = placeOf(x, y);
    // A click on the scroll bar is not one on the timeline.
    if (
      event.currentTarget !== scroller.current ||
      x > event.currentTarget.getBoundingClientRect().left + HEAD + seen.current.width
    )
      return;
    pointer.current = { x, y, isFree: event.altKey };
    const clipId = target.closest<HTMLElement>("[data-clip]")?.dataset.clip;
    event.currentTarget.setPointerCapture(event.pointerId);
    if (!clipId) {
      if (!target.closest(".tl-ruler")) props.onSelect([]);
      gesture.current = { type: "scrub" };
      follow();
      return;
    }
    const isChosen = selected.has(clipId);
    let clips = isChosen ? selection : [clipId];
    if (event.ctrlKey || event.shiftKey || event.metaKey) {
      clips = isChosen ? selection.filter((id) => id !== clipId) : [...selection, clipId];
      props.onSelect(clips);
      if (isChosen) return;
    } else if (!isChosen) props.onSelect(clips);
    setStop(clipId);
    const edge = target.closest<HTMLElement>("[data-edge]")?.dataset.edge;
    const type = edge === "start" || edge === "end" ? edge : "move";
    const moving = type === "move" ? clips : [clipId];
    gesture.current = {
      ...{ type, clipId, clips: moving, frame, row, x, y, hasMoved: false },
      wasSelected: isChosen,
      points: snapPoints(project, moving, clock.frame),
      plan: { project, move: planMove(project, moving) },
    };
  };
  const onPointerMove = (event: PointerEvent) => {
    if (!gesture.current) return;
    pointer.current = { x: event.clientX, y: event.clientY, isFree: event.altKey };
    follow();
    if (!scrolling.current) scrolling.current = requestAnimationFrame(scrollOn);
  };
  const onPointerUp = () => {
    const now = gesture.current;
    gesture.current = undefined;
    if (!now || now.type === "scrub") return;
    if (now.hasMoved && newest.current) {
      wantsFocus.current = true;
      void send(newest.current);
    } else if (now.wasSelected && selection.length > 1) props.onSelect([now.clipId]);
  };
  /** Ends a gesture without a change, for example when the user presses Escape. */
  const giveUp = useCallback(() => {
    if (!gesture.current) return false;
    gesture.current = undefined;
    setHeld(undefined);
    return true;
  }, [setHeld]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && giveUp()) event.stopPropagation();
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, [giveUp]);

  // ---- Drawing ----

  const marks = useMemo(
    () => ticks(rate, pixelsPerFrame, Math.max(0, range.from), Math.min(range.to, contentWidth)),
    [rate, pixelsPerFrame, range, contentWidth],
  );
  let clipsInView = 0;
  if (isZooming) {
    for (const { clips } of rows) {
      for (const { start, length } of clips) {
        const isNear =
          (start + length) * pixelsPerFrame >= range.from && start * pixelsPerFrame <= range.to;
        if (isNear) clipsInView += 1;
      }
    }
  }
  const isPlain = isZooming && clipsInView > MOST_PLACED && !held && !ghost;
  /** The zoom and the part in view that the clips are laid out for. */
  const placed = isPlain ? drawn : { pixelsPerFrame, range };
  const isInRange = (start: number, end: number) =>
    end * placed.pixelsPerFrame >= placed.range.from &&
    start * placed.pixelsPerFrame <= placed.range.to;
  /** The part of a clip whose pictures and waves are drawn, in pixels from its left edge. */
  const drawnPart = ({ start, length }: { start: number; length: number }) => {
    const [left, size] = [start * drawn.pixelsPerFrame, length * drawn.pixelsPerFrame];
    return {
      from: Math.min(size, Math.max(0, drawn.range.from - left)),
      to: Math.max(0, Math.min(size, drawn.range.to - left)),
    };
  };

  const plain = useRef<HTMLCanvasElement>(null);
  const plainRows = useMemo(
    (): PlainRow[] | undefined =>
      isPlain
        ? rows.map((track) => ({
            ...{ kind: track.kind, height: ROW[track.kind], isOff: isOff(track) },
            clips: track.clips.map((clip) => ({
              ...{ clip, face: faceOf(clip, graphicsById, mediaById), note: notes[clip.id] },
              isSelected: selected.has(clip.id),
            })),
            waiting: waiting.filter(({ trackId }) => trackId === track.id),
          }))
        : undefined,
    [isPlain, rows, graphicsById, mediaById, notes, selected, waiting],
  );
  useLayoutEffect(() => {
    if (!plainRows) return;
    const paint = () => {
      if (!plain.current) return;
      drawPlain(plain.current, plainRows, { ...seen.current, pixelsPerFrame: scale.current });
    };
    paint();
    paintPlain.current = paint;
    return () => {
      paintPlain.current = undefined;
    };
  }, [plainRows]);

  /**
   * The tracks with their clips. While a plain picture stands for them, they stay the very same,
   * unless something else than the zoom changes. So a clip keeps the focus and its name.
   */
  const keptRows = useRef<{ props: TimelineProps; stop: string | undefined; made: ReactNode }>(
    undefined,
  );
  const makeRows = () =>
    rows.map((track, row) => (
      // biome-ignore lint/a11y/useSemanticElements: as above
      // biome-ignore lint/a11y/useFocusableInteractive: the clips in it take the focus
      <div
        key={track.id}
        role="row"
        data-row={row}
        className={`tl-row tl-row-${track.kind}${isOff(track) ? " is-off" : ""}`}
        style={{ height: ROW[track.kind] }}
      >
        {/* biome-ignore lint/a11y/useSemanticElements: as above */}
        {/* biome-ignore lint/a11y/useFocusableInteractive: as above */}
        <div role="rowheader" className="tl-head">
          <TrackIcon kind={track.kind} />
          <span className="tl-track-name" title={track.name}>
            <bdi>{track.name}</bdi>
          </span>
          {trackActions?.(track)}
        </div>
        <div className="tl-lane" role="presentation">
          {gapsOf(track.clips).map((gap) => {
            const name = nameOfStop({ trackId: track.id, ...gap });
            if (!isInRange(gap.start, gap.end) && name !== tabStop) return null;
            const size = (gap.end - gap.start) * placed.pixelsPerFrame;
            const hasRoom = size >= 100;
            const from = timecode(gap.start, rate);
            return (
              // biome-ignore lint/a11y/useSemanticElements: as above
              // biome-ignore lint/a11y/useFocusableInteractive: the button in it takes the focus
              <div
                key={name}
                role="gridcell"
                className={`tl-gap${track.kind === "footage" && size >= 32 ? "" : " is-quiet"}`}
                style={{ left: inFrames(gap.start), width: inFrames(gap.end - gap.start) }}
              >
                <button
                  type="button"
                  data-gap={name}
                  tabIndex={name === tabStop ? 0 : -1}
                  aria-label={`Close gap, ${from} to ${timecode(gap.end, rate)}, ${track.name}`}
                  title="Close gap"
                  onFocus={() => setStop(name)}
                  onClick={() => {
                    settle();
                    const next = track.clips.find(({ start }) => start === gap.end);
                    void props
                      .onEdit((now) => closeGap(now, track.id, gap.start))
                      .then((isDone) => isDone && props.onSay("Gap closed"));
                    if (next)
                      goTo({
                        trackId: track.id,
                        start: gap.start,
                        end: gap.end,
                        clip: next.id,
                      });
                  }}
                >
                  <GapIcon />
                  {hasRoom && <span>Close gap</span>}
                </button>
              </div>
            );
          })}
          {track.clips.map((clip) => {
            if (!isInRange(clip.start, endOf(clip)) && clip.id !== tabStop) return null;
            const { source } = clip;
            const media = source.type === "media" ? source.mediaId : "";
            return (
              <ClipView
                key={clip.id}
                clip={clip}
                face={faceOf(clip, graphicsById, mediaById)}
                trackName={track.name}
                trackKind={track.kind}
                height={ROW[track.kind] - ROW_FREE}
                rate={rate}
                mediaLength={mediaById.get(media)?.length}
                view={views[media]}
                note={notes[clip.id]}
                detail={detailOf(clip.length * placed.pixelsPerFrame)}
                pixelsPerFrame={drawn.pixelsPerFrame}
                {...drawnPart(clip)}
                isSelected={selected.has(clip.id)}
                isHeld={heldClips.has(clip.id)}
                isStop={clip.id === tabStop}
              />
            );
          })}
          {[...waiting, ...(ghost ? [{ ...ghost, id: "" }] : [])]
            .filter(({ trackId }) => trackId === track.id)
            .map(({ id, start, length, name }) => (
              <div
                key={id}
                aria-hidden="true"
                className={`tl-waiting${id ? "" : " is-ghost"}`}
                style={{
                  left: start * placed.pixelsPerFrame,
                  width: length * placed.pixelsPerFrame - 2,
                }}
              >
                <span>{id ? `Making ${name.charAt(0).toLowerCase()}${name.slice(1)}…` : name}</span>
              </div>
            ))}
        </div>
      </div>
    ));
  const isKept = isPlain && keptRows.current?.props === props && keptRows.current.stop === tabStop;
  const madeRows = isKept ? keptRows.current?.made : makeRows();
  keptRows.current = { props, stop: tabStop, made: madeRows };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: every gesture here has keys of its own
    <div
      ref={scroller}
      className={`tl${held ? " is-dragging" : ""}${isPlain ? " is-plain" : ""}`}
      tabIndex={-1}
      onScroll={look}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={giveUp}
      onFocus={({ target }) => {
        const { dataset } = target as HTMLElement;
        focused.current = {
          element: target,
          name: dataset.clip ?? dataset.gap,
          row: rowOf(target),
        };
        // The keys work on the selected clips, so a clip that is reached with Tab becomes one.
        const { clip } = (target as HTMLElement).dataset;
        if (clip && selection.length === 0 && target.matches(":focus-visible")) {
          props.onSelect([clip]);
        }
      }}
      onDoubleClick={(event) => {
        const clip = (event.target as HTMLElement).closest<HTMLElement>("[data-clip]");
        if (clip?.dataset.clip) props.onOpen(clip.dataset.clip);
      }}
    >
      <div className="tl-content" style={{ width: HEAD + contentWidth }}>
        <div className="tl-top" style={{ height: RULER }} aria-hidden="true">
          <div className="tl-head" />
          <div className="tl-ruler" style={frameOf(pixelsPerFrame)}>
            {marks.map(({ frame, label }) => (
              <span key={frame} style={{ left: inFrames(frame) }}>
                {label}
              </span>
            ))}
          </div>
        </div>
        {isPlain && (
          <div className="tl-plain" aria-hidden="true">
            <canvas ref={plain} />
          </div>
        )}
        {/* biome-ignore lint/a11y/useSemanticElements: a table cannot be laid out along a time line */}
        <div
          role="grid"
          aria-label="Timeline"
          aria-multiselectable="true"
          style={frameOf(placed.pixelsPerFrame)}
        >
          {madeRows}
        </div>
        <div className="tl-rest" aria-hidden="true">
          <div className="tl-head" />
        </div>
        {held?.guide !== undefined && (
          <div className="tl-guide" style={{ left: HEAD + held.guide * pixelsPerFrame }} />
        )}
        <div className="tl-playhead" ref={head} style={{ left: HEAD }} aria-hidden="true">
          <i />
        </div>
      </div>
    </div>
  );
}

/** How wide a frame is, for all inside that has its place in frames. */
const frameOf = (pixels: number) => ({ "--frame": `${pixels}px` }) as CSSProperties;

const isOff = (track: Track) => track.hidden || (track.kind === "sound" && track.muted);

const rowOf = (element: Element) =>
  Number(element.closest<HTMLElement>("[data-row]")?.dataset.row ?? 0);

/** How far a stop is from a frame. */
const away = ({ start, end }: Stop, frame: number) =>
  frame < start ? start - frame : Math.max(0, frame - end + 1);

/** The row at a height, counted from the top, where the last track is. */
function rowAt(tracks: readonly Track[], y: number): number {
  let bottom = RULER;
  const rows = tracks.toReversed();
  const row = rows.findIndex(({ kind }) => {
    bottom += ROW[kind];
    return y < bottom;
  });
  return row < 0 ? rows.length - 1 : row;
}

const ICONS = {
  graphics: <path d="M4 6V4.5h12V6M10 4.5v11M8 15.5h4" />,
  footage: (
    <>
      <rect x="3" y="4.5" width="14" height="11" rx="1.5" />
      <path d="M7 4.5v11M13 4.5v11" />
    </>
  ),
  sound: <path d="M4 8v4M7 5.5v9M10 3.5v13M13 6.5v7M16 8.5v3" />,
};

const TrackIcon = ({ kind }: { kind: Track["kind"] }) => <Icon>{ICONS[kind]}</Icon>;
const GapIcon = () => (
  <Icon>
    <path d="M3 5v10M17 5v10M8.5 10H5M11.5 10H15M6.5 8.5 5 10l1.5 1.5M13.5 8.5 15 10l-1.5 1.5" />
  </Icon>
);
const Icon = ({ children }: { children: ReactNode }) => (
  <svg
    className="tl-icon"
    aria-hidden="true"
    width="18"
    height="18"
    viewBox="0 0 20 20"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    {children}
  </svg>
);

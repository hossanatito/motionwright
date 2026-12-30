// The preview itself: it draws the clips near the playhead into an element, plays their sound, and
// moves the playhead by the one clock that all of them follow.
import type {
  App,
  Clip,
  ClipId,
  GraphicId,
  MediaId,
  ProjectState,
} from "../../../apps/desktop/src/real-app.ts";
import { FileAnswers, GraphicAnswers } from "./answers.ts";
import { PlayClock } from "./clock.ts";
import { GraphicLayer, type Layer, MediaLayer, type Moment } from "./layers.ts";
import { appHosts, chooseLive, StoppedPages } from "./pages.ts";
import { placeIn } from "./place.ts";
import { LIVE_GRAPHICS } from "./playback.ts";
import { keepFullRefresh, RefreshRate } from "./refresh.ts";
import { clipsNear, covers, endOf, levels, type NearClip } from "./schedule.ts";
import { LEAD_SECONDS, SoundOutput } from "./sound.ts";
import { Sounds } from "./sounds.ts";
import type { Steering } from "./steering.ts";

/** The part of the app that the preview uses. */
export type PreviewSource = Pick<
  App,
  | "prepareGraphic"
  | "mediaView"
  | "soundUrl"
  | "onGraphicRendered"
  | "onGraphicFailed"
  | "onMediaViewChanged"
>;

/** What each event tells its listeners. */
export interface StageEvents {
  /** The frame that the playhead is at now. */
  frame: number;
  playing: boolean;
  /**
   * A clip cannot be shown or heard; the rest still plays. `message` is written for the user. It is
   * `null` once that is over, also because the clip is no longer in the project. Another project
   * begins without any.
   */
  problem: { clipId: ClipId; message: string | null };
}

/** The picture and sound of the open project. Frames are those of the timeline. */
export interface Stage {
  /** Shows this state from now on. The playhead stays where it is. */
  setProject(state: ProjectState): void;
  /** Plays up to where the last clip ends. From there it starts again at the beginning. */
  play(): void;
  pause(): void;
  /** Goes to a frame, and goes on playing if it was. */
  seek(frame: number): void;
  readonly frame: number;
  readonly playing: boolean;
  /** Answers with a function that stops the listening. */
  on<Name extends keyof StageEvents>(
    event: Name,
    listener: (payload: StageEvents[Name]) => void,
  ): () => void;
  /** Stops everything and empties the element. */
  close(): void;
}

/** How often the sound is seen to, and all that must go on while the window is not drawn. */
const TICK_MS = 250;
/** While it plays, the clips that come next are loaded this far apart, unless they are due soon. */
const LOAD_EVERY_MS = 150;
const SOON_SECONDS = 1;
/**
 * Without a refresh for this long the window is hidden, though not every system says so. Or the
 * computer stood still. In both cases that time does not count.
 */
const AWAY_AFTER_MS = 1500;
/**
 * After a jump the old picture stays until all of the new one is there, so that no footage is seen
 * without the graphic over it. But no longer than this: the user has to see that something happened,
 * and what is missing by then may never come.
 */
const HOLD_LIMIT_MS = 1000;
/** While the user drags the playhead on, what has not come by then is given up for a newer place. */
const DRAG_LIMIT_MS = 250;
/** A shorter step is not a jump, if the same clips are seen before and after it. */
const JUMP_SECONDS = 1;
/** Words that come back on the stage within this time are no news to a screen reader's user. */
const NEWS_AFTER_MS = 45_000;
/** Without a sound output by then, the project plays without sound until there is one. */
const OUTPUT_LIMIT_MS = 600;

const NO_TRANSITION =
  "The preview shows this transition as a cut. The exported video has the transition.";

/** What plays now. The clock is missing for the moment that the sound output needs to wake up. */
interface Run {
  from: number;
  askedAt: number;
  clock?: PlayClock;
}

export function createStage(element: HTMLElement, app: PreviewSource): Stage {
  return makeStage(element, app, { liveGraphics: LIVE_GRAPHICS });
}

export function makeStage(
  element: HTMLElement,
  app: PreviewSource,
  { liveGraphics }: { liveGraphics: boolean },
): Stage {
  let state: ProjectState | undefined;
  let framesPerSecond = 30;
  /** Where the last clip ends. */
  let end = 0;
  let frame = 0;
  let run: Run | undefined;
  let isClosed = false;
  let nextDraw = 0;
  let endPulse: (() => void) | undefined;
  let sounds: Sounds | undefined;
  const layers = new Map<string, Layer>();
  let lastDrawn = 0;
  let lastRefresh = performance.now();
  /** Since when nobody can see the stage. */
  let awaySince: number | undefined;
  let hasRoom = true;
  /** The frame on the stage, or coming there. It is behind `frame` while the old picture is held. */
  let drawn = 0;
  /** The playhead has jumped since the last picture. */
  let hasJumped = false;
  /** What can be seen now. */
  let onStage: NearClip[] = [];
  let held: { clips: NearClip[]; since: number; askedAt: number; isAsked: boolean } | undefined;
  /** Nobody waits a second time for one that did not come in time, until it has come. */
  const overdue = new WeakSet<Layer>();
  /** What was last told of clips that have a problem. */
  const messages = new Map<ClipId, string>();
  const listeners = new Map<keyof StageEvents, Set<(payload: never) => void>>();

  const picture = document.createElement("div");
  const words = document.createElement("div");
  picture.style.cssText =
    "position:absolute;transform-origin:0 0;overflow:hidden;background:#000;contain:strict";
  words.style.cssText =
    "position:absolute;left:0;right:0;bottom:0;display:grid;gap:4px;padding:8px;" +
    "justify-items:start;pointer-events:none;font:13px/1.4 'IBM Plex Sans',sans-serif";
  // Not seen, but read out. The words themselves come and go with the playhead.
  const status = document.createElement("div");
  status.setAttribute("role", "status");
  status.style.cssText =
    "position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap";
  /** When each line was last on the stage. */
  const seenAt = new Map<string, number>();
  element.append(picture, words, status);

  const tell = <Name extends keyof StageEvents>(event: Name, payload: StageEvents[Name]) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload as never);
  };

  // ---- What is on the stage ----

  /** Whether nobody can see the stage now. The browser then draws no page that is in it. */
  const isAway = (now: number) => document.hidden || now - lastRefresh > AWAY_AFTER_MS || !hasRoom;

  const redraw = () => {
    if (nextDraw !== 0 || isClosed) return;
    nextDraw = requestAnimationFrame((at) => {
      nextDraw = 0;
      const now = performance.now();
      // While the project stands still nothing is drawn in between that could have noticed it.
      if (isAway(now)) awaySince ??= lastRefresh;
      lastRefresh = now;
      if (run) {
        shared.refresh.saw(at);
        advance(now);
        // It may have come to the end.
        if (run) redraw();
        else draw(now);
      } else draw(now);
    });
  };
  const files = new FileAnswers(app, redraw);
  const graphics = new GraphicAnswers(app, redraw);
  const shared = {
    framesPerSecond,
    refresh: new RefreshRate(),
    group: new Set<Steering>(),
    stopped: new StoppedPages(),
    hosts: appHosts,
    onChange: redraw,
  };

  // Nothing is listened to before there is something to show.
  let stops: Promise<(() => void) | undefined>[] | undefined;
  const listen = () => {
    stops ??= [
      app.onMediaViewChanged(({ mediaId }) => {
        files.changed(mediaId);
        sounds?.changed(mediaId);
        redraw();
      }),
      app.onGraphicRendered(({ graphicId, key, url }) => graphics.rendered(graphicId, key, url)),
      app.onGraphicFailed(({ graphicId, key, reason }) => graphics.failed(graphicId, key, reason)),
      // If listening was refused, there is nothing to stop.
    ].map((listening) => listening.catch(() => undefined));
  };

  const makeLayer = ({ source }: Clip): Layer | undefined => {
    if (source.type === "media") {
      const item = state?.project.media.find(({ id }) => id === source.mediaId);
      if (!item || item.kind === "audio") return undefined;
      return new MediaLayer(item, () => files.get(item.id), shared);
    }
    const first = graphicOf(source.graphicId);
    if (!first) return undefined;
    let newest = first;
    const latest = () => {
      newest = graphicOf(first.id) ?? newest;
      return newest;
    };
    const answer = () => {
      const { width, height } = sizeOf(state);
      const { num, den } = state?.project.frameRate ?? { num: 30, den: 1 };
      return graphics.get(latest(), { width, height, rate: `${num}/${den}` });
    };
    return new GraphicLayer(latest, answer, shared, liveGraphics);
  };
  const graphicOf = (graphicId: GraphicId) => state?.graphics.find(({ id }) => id === graphicId);

  /** What makes a layer another one, and not the same one changed. */
  const nameOf = (clip: Clip) => JSON.stringify([state?.folder, clip.id, clip.source]);

  /** Brings the stage up to where the playhead is. */
  const draw = (now: number, position?: number) => {
    if (!state || isClosed) return;
    lastDrawn = now;
    const isHidden = isAway(now);
    mindHold(now, isHidden);
    const near = clipsNear(state.project, drawn);
    if (near.length > 0) listen();
    sizeUp();

    const heldNames = new Set(held?.clips.map(({ clip }) => nameOf(clip)));
    const seen = near.filter(
      ({ clip, trackIndex }) => isSeen(trackIndex) && !heldNames.has(nameOf(clip)),
    );
    // Also those that are far away now.
    if (held) seen.push(...held.clips);
    const names = new Set(seen.map(({ clip }) => nameOf(clip)));
    for (const [name, layer] of layers) {
      if (names.has(name)) continue;
      layer.close();
      layers.delete(name);
    }
    if (isHidden) awaySince ??= lastRefresh;
    else if (awaySince !== undefined) {
      for (const layer of layers.values()) layer.wake(now, now - awaySince);
      awaySince = undefined;
    }
    const moment: Moment = { now, frame: drawn, isAway: isHidden, isHeld: held !== undefined };
    // Until the sound is heard, the first frame stands.
    const early = framesPerSecond / shared.refresh.hz / 2;
    if (run && position !== undefined && position >= run.from - early) moment.position = position;
    makeLayers(seen, now);
    shareOutPages(seen);
    // The first track is at the back, and the later of two clips in front.
    seen.sort((a, b) => a.trackIndex - b.trackIndex || a.clip.start - b.clip.start);
    for (const [index, one] of seen.entries()) {
      const { clip } = one;
      const layer = layers.get(nameOf(clip));
      if (!layer) continue;
      const isCovered = covers(clip, drawn) && !held;
      const { style } = layer.element;
      if (!heldNames.has(nameOf(clip))) {
        style.zIndex = String(index);
        style.visibility = isCovered ? "visible" : "hidden";
        style.opacity = String(isCovered ? levels(clip, drawn).opacity : 1);
      }
      layer.update(clip, moment);
      if (!layer.isComing) overdue.delete(layer);
    }
    if (held) {
      // What was asked for may be there already, and then nothing else says so.
      if (!held.isAsked) redraw();
      held.isAsked = true;
    } else onStage = seen.filter(({ clip }) => covers(clip, drawn) && layers.has(nameOf(clip)));
    files.keepOnly(new Set(seen.flatMap(({ clip }) => mediaIdOf(clip))));
    graphics.keepOnly(new Set(seen.flatMap(({ clip }) => graphicIdOf(clip))));
    writeWords(near, now);
  };

  /** Holds the old picture after a jump, lets go of it, and says which frame to draw. */
  const mindHold = (now: number, isHidden: boolean) => {
    if (held) {
      if (run && hasJumped) held.isAsked = false;
      const isNewer = !run && frame !== drawn;
      const missing = layersAt(drawn).filter((layer) => layer?.isComing !== false);
      const isWaiting =
        !held.isAsked || missing.some((layer) => layer === undefined || !overdue.has(layer));
      const isTooLate = now - held.since > HOLD_LIMIT_MS;
      if (isTooLate) for (const layer of missing) if (layer) overdue.add(layer);
      if (isHidden || isTooLate || !isWaiting) {
        letGo();
        // All of it is there, so it is seen once, though the user may have dragged on.
        if (isNewer) {
          hasJumped = true;
          redraw();
          return;
        }
      } else if (isNewer && now - held.askedAt < DRAG_LIMIT_MS) return;
      else if (isNewer) [held.askedAt, held.isAsked] = [now, false];
    } else if (hasJumped && !isHidden && isAnother()) {
      // One that was deleted since the last picture goes at once.
      const all = state?.project.tracks.flatMap(({ clips }) => clips.map(nameOf));
      const clips = onStage.filter(({ clip }) => {
        return layers.has(nameOf(clip)) && all?.includes(nameOf(clip));
      });
      for (const { clip } of clips) layers.get(nameOf(clip))?.hold();
      held = { clips, since: now, askedAt: now, isAsked: false };
    }
    hasJumped = false;
    drawn = frame;
  };

  const letGo = () => {
    for (const { clip } of held?.clips ?? []) layers.get(nameOf(clip))?.release();
    held = undefined;
  };

  /** The clips to be seen at a frame. */
  const clipsAt = (at: number) =>
    state
      ? clipsNear(state.project, at).filter(
          ({ clip, trackIndex }) => isSeen(trackIndex) && covers(clip, at),
        )
      : [];
  /** Their layers. Clips that cannot have one are not waited for. */
  const layersAt = (at: number) =>
    clipsAt(at)
      .filter(({ clip }) => missing(clip) === undefined && !isSoundOnly(clip))
      .map(({ clip }) => layers.get(nameOf(clip)));

  /** Whether parts of the picture could be seen to change one after the other. */
  const isAnother = () => {
    const names = (clips: NearClip[]) =>
      clips
        .map(({ clip }) => nameOf(clip))
        .sort()
        .join();
    const next = clipsAt(frame);
    if (names(next) !== names(onStage)) return true;
    return next.length > 1 && Math.abs(frame - drawn) > JUMP_SECONDS * framesPerSecond;
  };

  const isSeen = (trackIndex: number) => {
    const track = state?.project.tracks[trackIndex];
    return track !== undefined && track.kind !== "sound" && !track.hidden;
  };

  /** Says which of the graphics may have live pages. */
  const shareOutPages = (seen: NearClip[]) => {
    const all = seen.flatMap(({ clip }) => {
      const layer = layers.get(nameOf(clip));
      if (!(layer instanceof GraphicLayer)) return [];
      layer.mayBeLive = true;
      if (!layer.wantsPage) return [];
      const { hasPage } = layer;
      return [{ layer, hasPage, isCovered: covers(clip, drawn), wait: until(clip) }];
    });
    const live = chooseLive(all);
    for (const one of all) one.layer.mayBeLive = live.has(one);
  };

  /** How many frames it is until the playhead gets to a clip. */
  const until = ({ start, length }: Clip) =>
    start + length <= drawn ? Number.POSITIVE_INFINITY : Math.max(0, start - drawn);

  let lastMade = Number.NEGATIVE_INFINITY;
  /**
   * Makes the layers that are not here yet, those that are due next first. While the project plays,
   * to make several at once would hold it up, and there is time: they are not seen yet.
   */
  const makeLayers = (seen: NearClip[], now: number) => {
    const wanted = seen.map(({ clip }) => clip).filter((clip) => !layers.has(nameOf(clip)));
    wanted.sort((a, b) => until(a) - until(b));
    let isOneMade = false;
    for (const clip of wanted) {
      if (run && !covers(clip, drawn)) {
        const isSoon = until(clip) < SOON_SECONDS * framesPerSecond;
        if (isOneMade || !(isSoon || now - lastMade >= LOAD_EVERY_MS)) return;
      }
      const layer = makeLayer(clip);
      if (!layer) continue;
      [lastMade, isOneMade] = [now, true];
      layers.set(nameOf(clip), layer);
      picture.append(layer.element);
    }
  };

  let place = "";
  const sizeUp = () => {
    const size = sizeOf(state);
    const area = element.getBoundingClientRect();
    const { left, top, width, height } = area;
    const next = [size.width, size.height, left, top, width, height, devicePixelRatio].join();
    if (next === place) return;
    place = next;
    hasRoom = width > 0 && height > 0;
    const on = placeIn(area, size, devicePixelRatio);
    picture.style.width = `${size.width}px`;
    picture.style.height = `${size.height}px`;
    // The browser rounds the place of a layer, but not a shift that is part of its scaling.
    picture.style.left = `${on.left}px`;
    picture.style.top = `${on.top}px`;
    const scale = on.scale || 1;
    picture.style.transform = `scale(${scale})`;
    // One pixel, although it is drawn smaller together with the picture. The page says when there is
    // an outline. The browser leaves off what is less than a whole pixel, so it is rounded up.
    const line = Math.ceil(devicePixelRatio / scale) / devicePixelRatio;
    picture.style.outlineWidth = `${line}px`;
  };
  const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(redraw);
  // When something around the stage changes its size, the stage may move and keep its own.
  for (let one: Element | null = element; one; one = one.parentElement) observer?.observe(one);
  try {
    // With another scaling of the screen, only this changes. The window on a Mac does not know it.
    observer?.observe(element, { box: "device-pixel-content-box" });
  } catch {
    observer?.observe(element);
  }

  /** Says on the stage what is wrong with the clips under the playhead, and tells the listeners. */
  const writeWords = (near: NearClip[], now: number) => {
    const lines: string[] = [];
    for (const { clip, trackIndex } of near) {
      if (!isSeen(trackIndex) && state?.project.tracks[trackIndex]?.muted) continue;
      const layer = layers.get(nameOf(clip));
      const problem = layer?.problem ?? missing(clip) ?? sounds?.problemOf(clip);
      if (problem !== undefined && messages.get(clip.id) !== problem) {
        tell("problem", { clipId: clip.id, message: problem });
      }
      if (problem !== undefined) messages.set(clip.id, problem);
      // While it is loading nobody knows yet.
      else if (messages.has(clip.id) && isRight(clip, trackIndex)) {
        messages.delete(clip.id);
        tell("problem", { clipId: clip.id, message: null });
      }
      if (!covers(clip, drawn)) continue;
      const isMixing = clip.transitionIn && drawn < clip.start + clip.transitionIn.length;
      const note = layer?.note ?? sounds?.noteOf(clip, now);
      for (const line of [problem, note, layer && isMixing ? NO_TRANSITION : undefined]) {
        if (line !== undefined && !lines.includes(line)) lines.push(line);
      }
    }
    readOut(lines, now);
    if (lines.join("\n") === [...words.children].map((line) => line.textContent).join("\n")) return;
    words.replaceChildren(
      ...lines.map((line) => {
        const box = document.createElement("p");
        box.style.cssText =
          "margin:0;padding:4px 10px;border-radius:4px;background:#1F1F1F;color:#DEDEDE;max-width:60ch";
        box.textContent = line;
        return box;
      }),
    );
  };
  const readOut = (lines: string[], now: number) => {
    const isNews = (line: string) => now - (seenAt.get(line) ?? -Infinity) > NEWS_AFTER_MS;
    const news = lines.filter(isNews);
    for (const line of lines) seenAt.set(line, now);
    if (news.length === 0) return;
    const said = document.createElement("div");
    said.textContent = news.join(" ");
    status.replaceChildren(said);
  };

  const isSoundOnly = ({ source }: Clip) =>
    source.type === "media" &&
    state?.project.media.some(({ id, kind }) => id === source.mediaId && kind === "audio") === true;

  /** Whether all that there is of a clip can be seen and heard. */
  const isRight = (clip: Clip, trackIndex: number) => {
    const isSound = state?.project.tracks[trackIndex]?.kind === "sound" || isSoundOnly(clip);
    const isSeen = isSound || layers.get(nameOf(clip))?.isShown === true;
    return isSeen && sounds?.isWaiting(clip) !== true;
  };
  const missing = ({ source }: Clip) => {
    if (source.type === "graphic") {
      return graphicOf(source.graphicId) ? undefined : "This graphic is missing.";
    }
    const isThere = state?.project.media.some(({ id }) => id === source.mediaId);
    return isThere ? undefined : "The file of this clip is missing.";
  };

  // ---- Where the playhead is ----

  const goTo = (next: number) => {
    if (next === frame) return;
    frame = next;
    tell("frame", frame);
  };

  const findSounds = () => {
    if (sounds || typeof AudioContext === "undefined" || !state) return;
    const hasSound = state.project.media.some(({ hasAudio }) => hasAudio);
    if (!hasSound) return;
    sounds = new Sounds(app, new SoundOutput(), redraw);
    if (!run) sounds.output.rest();
  };
  const updateSounds = () => {
    findSounds();
    if (!sounds || !state) return;
    const near = clipsNear(state.project, frame);
    sounds.update(state, near, frame / framesPerSecond);
  };

  /** Starts the clock if the sound output is awake, or can be done without. */
  const startClock = (now: number) => {
    if (!run || run.clock) return;
    const second = run.from / framesPerSecond;
    if (sounds?.output.wake()) {
      run.clock = new PlayClock(sounds.output.read);
      run.clock.startAt(now, second, sounds.output.context.currentTime + LEAD_SECONDS);
      sounds.play(run.clock.outputAt(0), second);
    } else if (!sounds || now - run.askedAt > OUTPUT_LIMIT_MS) {
      run.clock = new PlayClock();
      run.clock.startAt(now, second);
    }
  };

  /** The sound output can stop, and come back, while the project plays. */
  const mindOutput = (now: number, before: PlayClock["source"], second: number) => {
    if (!run?.clock || !sounds) return;
    if (before === "sound" && run.clock.source === "system") sounds.stop();
    else if (before === "system" && sounds.output.wake()) {
      const clock = new PlayClock(sounds.output.read);
      clock.startAt(now, second);
      run.clock = clock;
      sounds.play(clock.outputAt(0), second);
    }
  };

  /** Moves the playhead to where the clock is, and all that plays with it. */
  const advance = (now: number) => {
    if (!run) return;
    startClock(now);
    if (!run.clock) {
      draw(now);
      return;
    }
    if (run.clock.hasLept(now)) {
      // Nobody has seen or heard what would have been played meanwhile.
      pause();
      return;
    }
    const { source } = run.clock;
    const second = run.clock.position(now);
    const position = second * framesPerSecond;
    const next = Math.floor(position + 1e-6);
    if (next >= end) {
      // A deleted clip can leave the playhead past the end.
      goTo(Math.max(0, end - 1));
      pause();
      return;
    }
    goTo(Math.max(next, frame));
    // A listener may have paused, or gone elsewhere.
    if (!run?.clock) return;
    mindOutput(now, source, second);
    draw(now, position);
  };

  const start = (from: number) => {
    run = { from, askedAt: performance.now() };
    sounds?.stop();
    updateSounds();
    startClock(run.askedAt);
    redraw();
  };

  const play = () => {
    if (run || end === 0 || isClosed) return;
    if (frame >= end - 1) {
      hasJumped = true;
      goTo(0);
    }
    start(frame);
    endPulse ??=
      typeof HTMLCanvasElement.prototype.captureStream === "function"
        ? keepFullRefresh(element)
        : undefined;
    tell("playing", true);
  };

  const pause = () => {
    if (!run) return;
    run = undefined;
    sounds?.stop();
    sounds?.output.rest();
    endPulse?.();
    endPulse = undefined;
    tell("playing", false);
    redraw();
  };

  const ticking = setInterval(() => {
    const now = performance.now();
    // The window is not drawn while it is hidden, but the sound goes on.
    if (run && now - lastDrawn > TICK_MS) advance(now);
    updateSounds();
    sounds?.tick(frame / framesPerSecond);
    if (!run) redraw();
  }, TICK_MS);

  return {
    setProject(next) {
      const { num, den } = next.project.frameRate;
      if (state?.folder !== next.folder) messages.clear();
      const clips = new Set(next.project.tracks.flatMap(({ clips }) => clips.map(({ id }) => id)));
      const deleted = [...messages.keys()].filter((clipId) => !clips.has(clipId));
      // What was changed is seen at once.
      letGo();
      state = next;
      end = endOf(next.project);
      if (framesPerSecond !== num / den) {
        framesPerSecond = num / den;
        shared.framesPerSecond = framesPerSecond;
        for (const layer of layers.values()) layer.close();
        layers.clear();
        if (run) start(frame);
      }
      updateSounds();
      redraw();
      for (const clipId of deleted) {
        messages.delete(clipId);
        tell("problem", { clipId, message: null });
      }
    },
    play,
    pause,
    seek(to) {
      const next = Math.max(0, Math.floor(to));
      hasJumped = true;
      goTo(next);
      if (run) start(next);
      redraw();
    },
    get frame() {
      return frame;
    },
    get playing() {
      return run !== undefined;
    },
    on(event, listener) {
      const all = listeners.get(event) ?? new Set();
      listeners.set(event, all.add(listener));
      return () => void all.delete(listener);
    },
    close() {
      listeners.clear();
      pause();
      isClosed = true;
      clearInterval(ticking);
      cancelAnimationFrame(nextDraw);
      observer?.disconnect();
      for (const stop of stops ?? []) void stop.then((end) => end?.());
      for (const layer of layers.values()) layer.close();
      layers.clear();
      sounds?.close();
      picture.remove();
      words.remove();
      status.remove();
    },
  };
}

const sizeOf = (state: ProjectState | undefined) =>
  state?.project.sizes[0] ?? { width: 1920, height: 1080 };
const mediaIdOf = ({ source }: Clip): MediaId[] =>
  source.type === "media" ? [source.mediaId] : [];
const graphicIdOf = ({ source }: Clip): GraphicId[] =>
  source.type === "graphic" ? [source.graphicId] : [];

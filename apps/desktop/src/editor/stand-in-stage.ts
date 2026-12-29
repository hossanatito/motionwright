// A thin stand-in for the preview, until `createStage` of @motionwright/preview-clock draws and
// plays. It keeps the time of that package's own stand-in, and draws the words and names of what
// is on screen, without any sound. To throw it away, delete this file and import `createStage`
// from @motionwright/preview-clock in `StagePanel.tsx`.
import {
  createStage as createClock,
  type PreviewSource,
  type Stage,
} from "@motionwright/preview-clock";
import type { Clip, Graphic, MediaItem, MediaView, ProjectState } from "../real-app.ts";

export function createStage(element: HTMLElement, app: PreviewSource): Stage {
  const clock = createClock(element, app);
  const canvas = document.createElement("canvas");
  canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%";
  element.append(canvas);
  const problems = new Set<(problem: { clipId: string; message: string }) => void>();
  const views = new Map<string, MediaView>();
  const pictures = new Map<string, HTMLImageElement>();
  /** The graphics whose preview has been asked for, as they were then. */
  const prepared = new Map<string, string>();
  let state: ProjectState | undefined;
  let isClosed = false;
  let isWaiting = false;

  const redraw = () => {
    if (isWaiting) return;
    isWaiting = true;
    requestAnimationFrame(() => {
      isWaiting = false;
      if (!isClosed) draw();
    });
  };
  const askView = async (mediaId: string) => {
    try {
      views.set(mediaId, await app.mediaView(mediaId));
      redraw();
    } catch {
      // The project says that the file is missing.
    }
  };
  const picture = (url: string) => {
    const known = pictures.get(url);
    if (known) return known.complete && known.naturalWidth > 0 ? known : undefined;
    const image = new Image();
    image.onload = redraw;
    image.src = url;
    pictures.set(url, image);
    return undefined;
  };
  const prepare = async (clip: Clip, graphic: Graphic) => {
    const look = JSON.stringify([graphic.values, graphic.length]);
    if (prepared.get(graphic.id) === look) return;
    prepared.set(graphic.id, look);
    try {
      await app.prepareGraphic(graphic.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : "It could not be shown.";
      for (const listener of problems) listener({ clipId: clip.id, message });
    }
  };

  function draw() {
    const context = canvas.getContext("2d");
    const [size] = state?.project.sizes ?? [];
    if (!context || !state || !size) return;
    const scale = devicePixelRatio || 1;
    canvas.width = Math.round(element.clientWidth * scale);
    canvas.height = Math.round(element.clientHeight * scale);
    context.scale(canvas.width / size.width, canvas.height / size.height);
    const { frame } = clock;
    for (const { kind, hidden, clips } of state.project.tracks) {
      if (kind === "sound" || hidden) continue;
      for (const clip of clips) {
        if (frame < clip.start || frame >= clip.start + clip.length) continue;
        const [since, left] = [frame - clip.start + 1, clip.start + clip.length - frame];
        const fades = [1, since / (clip.fadeIn || 1), left / (clip.fadeOut || 1)];
        context.globalAlpha = Math.min(...fades);
        const { source } = clip;
        if (source.type === "media") {
          const item = state.project.media.find(({ id }) => id === source.mediaId);
          if (item) drawMedia(context, size, clip, item);
        } else {
          const graphic = state.graphics.find(({ id }) => id === source.graphicId);
          if (!graphic) continue;
          drawWords(context, size, graphic);
          void prepare(clip, graphic);
        }
      }
    }
  }

  function drawMedia(
    context: CanvasRenderingContext2D,
    { width, height }: { width: number; height: number },
    clip: Clip,
    item: MediaItem,
  ) {
    const view = views.get(item.id);
    const strip = view?.strip;
    const image = picture(strip?.url ?? view?.pictureUrl ?? "");
    if (!image) {
      const name = item.file.split("/").at(-1) ?? "";
      context.fillStyle = "#34495a";
      context.fillRect(0, 0, width, height);
      context.fillStyle = "#dedede";
      context.font = `${Math.min(width, height) * 0.04}px sans-serif`;
      context.fillText(name, width * 0.05, height * 0.93);
      return;
    }
    let from: [number, number, number, number] = [0, 0, image.naturalWidth, image.naturalHeight];
    if (strip) {
      const shown = clip.trimStart + ((clock.frame - clip.start) * clip.speedPercent) / 100;
      const columns = Math.max(1, Math.floor(image.naturalWidth / strip.width));
      const count = columns * Math.max(1, Math.floor(image.naturalHeight / strip.height));
      const n = Math.min(count - 1, Math.floor(shown / strip.everyFrames));
      const [x, y] = [(n % columns) * strip.width, Math.floor(n / columns) * strip.height];
      from = [x, y, strip.width, strip.height];
    }
    const ratios = [width / from[2], height / from[3]] as const;
    const by = clip.fit === "cover" ? Math.max(...ratios) : Math.min(...ratios);
    const [across, down] = [from[2] * by, from[3] * by];
    context.save();
    context.beginPath();
    context.rect(0, 0, width, height);
    context.clip();
    context.drawImage(image, ...from, (width - across) / 2, (height - down) / 2, across, down);
    context.restore();
  }

  /** The words of a graphic, the first ones large. The real graphic looks different. */
  function drawWords(
    context: CanvasRenderingContext2D,
    { width, height }: { width: number; height: number },
    { settings, values, name }: Graphic,
  ) {
    const value = (id: string) => values[id] ?? settings.find((one) => one.id === id)?.default;
    const colours = settings.filter(({ type }) => type === "colour");
    const family = settings.find(({ type }) => type === "font");
    const lines = settings
      .filter(({ type }) => type === "text")
      .map(({ id }) => String(value(id) ?? ""));
    const font = JSON.stringify(String((family && value(family.id)) ?? "Figtree"));
    const least = Math.min(width, height);
    let y = height * 0.15;
    for (const [n, line] of (lines.some(Boolean) ? lines : [name]).entries()) {
      const tall = least * (n === 0 ? 0.145 : 0.05);
      context.font = `${n === 0 ? 800 : 500} ${tall}px ${font}, "IBM Plex Sans", sans-serif`;
      context.letterSpacing = n === 0 ? `${-0.03 * tall}px` : "0px";
      const colour = colours[Math.min(n, colours.length - 1)];
      context.fillStyle = String((colour && value(colour.id)) ?? "#ffffff");
      context.shadowColor = "#1d334680";
      context.shadowBlur = least * 0.04;
      y += tall * 0.85;
      context.fillText(line, width * 0.07, y, width * 0.86);
      y += tall * 0.15 + least * 0.03;
    }
    context.shadowBlur = 0;
  }

  const changed = app.onMediaViewChanged(({ mediaId }) => void askView(mediaId));
  // If listening was refused, there is nothing to stop.
  changed.catch(() => {});
  clock.on("frame", redraw);
  const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(redraw);
  observer?.observe(element);
  void document.fonts?.ready.then(redraw);

  return {
    setProject(next) {
      state = next;
      for (const { id, kind } of next.project.media) {
        if (kind !== "audio" && !views.has(id)) void askView(id);
      }
      clock.setProject(next);
      redraw();
    },
    play: clock.play,
    pause: clock.pause,
    seek: clock.seek,
    get frame() {
      return clock.frame;
    },
    get playing() {
      return clock.playing;
    },
    on(event, listener) {
      if (event !== "problem") return clock.on(event, listener);
      problems.add(listener as never);
      return () => void problems.delete(listener as never);
    },
    close() {
      isClosed = true;
      observer?.disconnect();
      void changed.then((stop) => stop());
      clock.close();
      canvas.remove();
    },
  };
}

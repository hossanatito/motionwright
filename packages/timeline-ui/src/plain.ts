import type { Face, Note } from "./clip-view.tsx";
import type { Clip, Track } from "./types.ts";

/** One track, with what its clips show. */
export interface PlainRow {
  kind: Track["kind"];
  height: number;
  isOff: boolean;
  clips: readonly {
    clip: Pick<Clip, "start" | "length">;
    face: Face;
    isSelected: boolean;
    note: Note | undefined;
  }[];
  waiting: readonly { start: number; length: number }[];
}

/** What a clip leaves free of its row above it, and beside the clip that touches it. */
const [TOP, APART] = [2, 2];
/** What is narrower than this has no room for its name. */
const LEAST_FOR_NAME = 26;

/**
 * Draws the clips that are in view as plain areas with their names, all on one canvas. This is
 * what a zoom shows until it rests: to give hundreds of clips new places at each step takes the
 * browser far longer. The colours come from the timeline's CSS.
 */
export function drawPlain(
  canvas: HTMLCanvasElement,
  rows: readonly PlainRow[],
  { left, width, pixelsPerFrame }: { left: number; width: number; pixelsPerFrame: number },
): void {
  const context = canvas.getContext("2d");
  if (!context) return;
  const height = rows.reduce((sum, row) => sum + row.height, 0);
  const scale = devicePixelRatio || 1;
  // To set the size clears the canvas too, but takes longer.
  const [wide, high] = [Math.ceil(width * scale), Math.ceil(height * scale)];
  if (canvas.width !== wide) canvas.width = wide;
  if (canvas.height !== high) canvas.height = high;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  context.setTransform(scale, 0, 0, scale, 0, 0);
  context.clearRect(0, 0, width, height);

  const css = getComputedStyle(canvas);
  const colour = (name: string) => css.getPropertyValue(`--${name}`).trim() || "#808080";
  const fills = {
    graphic: colour("graphic"),
    video: colour("video"),
    image: colour("video"),
    audio: colour("sound"),
    missing: colour("missing"),
  };
  const [words, accent, problem] = [colour("on-clip"), colour("accent"), colour("problem")];
  const edge = css.getPropertyValue("--clip-edge").trim();
  const small = `11px ${css.fontFamily || "sans-serif"}`;
  const large = `600 15px ${css.fontFamily || "sans-serif"}`;
  context.textBaseline = "top";

  let top = 0;
  for (const row of rows) {
    const [y, tall] = [top + TOP, row.height - TOP * 2 - 1];
    top += row.height;
    context.globalAlpha = row.isOff ? 0.4 : 1;
    const place = ({ start, length }: { start: number; length: number }) => {
      const x = start * pixelsPerFrame - left;
      const size = Math.max(2, length * pixelsPerFrame - APART);
      return x + size >= 0 && x <= width ? { x, size } : undefined;
    };
    for (const one of row.waiting) {
      const at = place(one);
      if (!at) continue;
      context.strokeStyle = words;
      context.lineWidth = 1;
      context.setLineDash([3, 3]);
      context.strokeRect(at.x + 0.5, y + 0.5, at.size - 1, tall - 1);
      context.setLineDash([]);
    }
    for (const { clip, face, isSelected, note } of row.clips) {
      const at = place(clip);
      if (!at) continue;
      const { x, size } = at;
      context.fillStyle =
        row.kind === "sound" && face.type === "video" ? fills.audio : fills[face.type];
      context.fillRect(x, y, size, tall);
      if (edge) {
        context.strokeStyle = edge;
        context.lineWidth = 1;
        context.strokeRect(x + 0.5, y + 0.5, size - 1, tall - 1);
      }
      if (note?.tone === "problem") {
        context.fillStyle = problem;
        context.fillRect(x, y, size, 2);
      }
      if (size >= LEAST_FOR_NAME) {
        context.save();
        context.beginPath();
        context.rect(x, y, size - 6, tall);
        context.clip();
        context.fillStyle = words;
        const isGraphic = face.type === "graphic";
        context.font = isGraphic ? large : small;
        const isAtTop = isGraphic || row.kind === "sound";
        const from = isAtTop ? y + (isGraphic ? 6 : 3) : y + tall - 18;
        context.fillText(isGraphic ? face.words : face.name, x + (isGraphic ? 10 : 8), from);
        context.restore();
      }
      if (isSelected) {
        // In high contrast the frame lies inside, as it does on the clips themselves.
        const [line, middle] = edge ? [4, 2] : [2, -1];
        context.strokeStyle = accent;
        context.lineWidth = line;
        context.strokeRect(x + middle, y + middle, size - middle * 2, tall - middle * 2);
      }
    }
  }
}

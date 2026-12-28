// Runs inside a graphic's preview page. It has no dependencies, and dropping its types leaves
// plain browser JavaScript.
import type { FromPage, ToPage } from "./types.js";

/**
 * Makes this page follow the editor's clock. Call it once, when fonts and pictures have loaded and
 * any frame can be drawn.
 *
 * `showFrame` draws one frame. If it returns a promise, the frame counts as drawn when that settles.
 */
export function followHost(options: {
  length: number;
  showFrame(frame: number): void | Promise<void>;
}): void {
  const { length, showFrame } = options;
  let next: number | undefined;
  let drawing = false;

  // The page's address is hidden from the editor and the editor's from it, so neither can be named
  // here. The messages hold nothing private.
  const say = (message: FromPage) => window.parent.postMessage(message, "*");

  const drawUntilCaughtUp = async () => {
    if (drawing) return;
    drawing = true;
    while (next !== undefined) {
      const frame = Math.min(next, length - 1);
      next = undefined;
      try {
        await showFrame(frame);
        await new Promise((done) => requestAnimationFrame(done));
        say({ mw: 1, type: "shown", frame });
      } catch (error) {
        say({
          mw: 1,
          type: "problem",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    drawing = false;
  };

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || !isShow(event.data)) return;
    next = event.data.frame;
    void drawUntilCaughtUp();
  });
  say({ mw: 1, type: "ready", length });
}

function isShow(data: unknown): data is ToPage {
  const message = data as Partial<ToPage> | null;
  return (
    message?.mw === 1 &&
    message.type === "show" &&
    Number.isSafeInteger(message.frame) &&
    (message.frame as number) >= 0
  );
}

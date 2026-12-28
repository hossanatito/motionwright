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

  const drawUntilCaughtUp = async () => {
    if (drawing) return;
    drawing = true;
    while (next !== undefined) {
      const frame = Math.min(next, length - 1);
      next = undefined;
      try {
        await showFrame(frame);
        await nextPaint();
        say({ mw: 1, type: "shown", frame });
      } catch (error) {
        reportProblem(error);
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

/**
 * Waits until the browser has laid out and painted what was just drawn. An animation frame's
 * callback runs before that, so it posts a task, which runs after it.
 */
function nextPaint(): Promise<void> {
  return new Promise((done) => {
    requestAnimationFrame(() => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        port1.close();
        done();
      };
      port2.postMessage(null);
    });
  });
}

/**
 * Tells the editor that something went wrong. Use it for whatever stops the page from getting as
 * far as `followHost`; a `showFrame` that fails is reported without it.
 */
export function reportProblem(error: unknown): void {
  say({
    mw: 1,
    type: "problem",
    message: error instanceof Error ? error.message : String(error),
  });
}

function say(message: FromPage): void {
  // Neither side can name the other's address: the page has none, and is not told the editor's.
  // The messages hold nothing private.
  window.parent.postMessage(message, "*");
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

// The page side of "show frame N" and "frame N is showing". A graphic's preview
// page never plays by itself; it only answers its host.

/**
 * Resolves once the page's changes are on their way to the screen. An animation
 * frame runs before the browser lays out and paints, so it alone is too early; a
 * task sent from inside it runs after that refresh is done.
 */
function afterPaint() {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    requestAnimationFrame(() => port2.postMessage(null));
  });
}

/**
 * @param {{ length: number, showFrame: (frame: number) => void | Promise<void> }} options
 */
export function follow({ length, showFrame }) {
  let wanted = null;
  let drawing = false;

  const say = (message) => window.parent.postMessage({ mw: 1, ...message }, "*");

  async function drawNewest() {
    if (drawing) return;
    drawing = true;
    while (wanted !== null) {
      const frame = wanted;
      wanted = null;
      try {
        await showFrame(frame);
        await afterPaint();
        say({ type: "shown", frame });
      } catch (error) {
        say({ type: "problem", message: String(error?.message ?? error) });
      }
    }
    drawing = false;
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const message = event.data;
    if (message?.mw !== 1 || message.type !== "show" || !Number.isInteger(message.frame)) return;
    wanted = Math.min(Math.max(message.frame, 0), length - 1);
    void drawNewest();
  });

  say({ type: "ready", length });
}

/** Tells the host about a page that could not start, instead of leaving it waiting. */
export function reportFailure(error) {
  window.parent.postMessage({ mw: 1, type: "problem", message: String(error?.message ?? error) }, "*");
}

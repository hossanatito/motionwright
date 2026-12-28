// Runs in the editor. It has no dependencies, and dropping its types leaves plain browser
// JavaScript.
import type { FromPage, ToPage } from "./types.js";

/**
 * Drives the preview page in `frame`. Connect before setting the frame's address, or the page's
 * `ready` may be missed.
 *
 * A frame shown before the page is ready is kept, and the newest one is sent once it is.
 */
export function connectPreview(
  frame: HTMLIFrameElement,
  handlers: {
    onReady(length: number): void;
    onShown(frame: number): void;
    onProblem(message: string): void;
  },
): { show(frame: number): void; close(): void } {
  let ready = false;
  let waiting: number | undefined;
  let closed = false;

  const send = (wanted: number) => {
    const message: ToPage = { mw: 1, type: "show", frame: wanted };
    // An isolated frame's origin is "null", which cannot be named as a target.
    frame.contentWindow?.postMessage(message, "*");
  };

  const listen = (event: MessageEvent) => {
    // The origin is "null" for every isolated frame, so only the window tells them apart.
    if (event.source === null || event.source !== frame.contentWindow) return;
    const message = readMessage(event.data);
    if (message === undefined) return;
    if (message.type === "ready") {
      ready = true;
      handlers.onReady(message.length);
      if (waiting !== undefined) send(waiting);
      waiting = undefined;
    } else if (message.type === "shown") {
      handlers.onShown(message.frame);
    } else {
      handlers.onProblem(message.message);
    }
  };
  window.addEventListener("message", listen);

  return {
    show(wanted) {
      if (closed) return;
      if (ready) send(wanted);
      else waiting = wanted;
    },
    close() {
      closed = true;
      window.removeEventListener("message", listen);
    },
  };
}

function readMessage(data: unknown): FromPage | undefined {
  const message = data as FromPage | null;
  if (message?.mw !== 1) return undefined;
  const isFrame = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
  switch (message.type) {
    case "ready":
      return isFrame(message.length) && message.length > 0 ? message : undefined;
    case "shown":
      return isFrame(message.frame) ? message : undefined;
    case "problem":
      return typeof message.message === "string" ? message : undefined;
    default:
      return undefined;
  }
}

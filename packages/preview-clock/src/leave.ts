// How the page of a graphic leaves.

/**
 * So long the empty page may take, times how slow the computer is. It takes a few hundredths of a
 * second, unless a page hangs that listens for `beforeunload`: a browser asks it first. WebView2 ended such
 * a page within a few seconds, and Chrome 159 on Linux within one. Only while DevTools or a test look into
 * them, or with the switch `--disable-hang-monitor`, they wait for longer than this. Engines keep their
 * pages from listening. A page that sends itself elsewhere faster than the empty page comes goes without
 * it after this time.
 */
const LIMIT_MS = 10_000;

/**
 * Whether the browser can move a frame without loading its page again, as `leave` has to. Edge and WebView2
 * can since version 133, of February 2025. In an older one a page that hangs could go on, and stop the same
 * graphic when it comes back. So no graphic has a page there, and each waits for its render.
 */
export function canLeave(): boolean {
  return typeof Element.prototype.moveBefore === "function";
}

/**
 * Takes a frame off the stage and its page out of the frame, whatever the page is doing, and says when
 * it is gone. An empty page comes in its place first. If only the frame is taken away, WebView2 lets a
 * page that hangs go on for 5 to 15 seconds, and if another page of its host comes meanwhile, for good,
 * with a whole core of the processor. The empty page ended it at once. It is not of any host, so it
 * needs no process and no place in the window's policy.
 */
export function leave(
  frame: HTMLIFrameElement,
  slowness: number,
  /** `isEmpty` is false if the empty page did not come in time, so a page that hangs may go on. */
  onGone: (isEmpty: boolean) => void,
): void {
  // With its page the frame would end, too, if the stage were taken away now. So it goes elsewhere.
  const place = document.createElement("div");
  place.hidden = true;
  if (frame.isConnected) {
    document.body.append(place);
    place.moveBefore(frame, null);
  }
  const end = (isEmpty: boolean) => {
    clearTimeout(limit);
    frame.removeEventListener("load", onLoad);
    place.remove();
    onGone(isEmpty);
  };
  const limit = setTimeout(() => end(false), LIMIT_MS * slowness);
  // A page of the graphic can say that it has loaded, too, as often as it likes. But only the empty one is
  // of the window's own site, so that the window can look into it.
  const onLoad = () => {
    if (frame.contentDocument) end(true);
  };
  frame.addEventListener("load", onLoad);
  // This holds for the pages that come from now on. None can run anything. The empty page gets the
  // window's site by it, and a page of the graphic only that of its own host, which the window cannot
  // look into either.
  frame.setAttribute("sandbox", "allow-same-origin");
  frame.src = "about:blank";
  // Somebody has taken it out before.
  if (!frame.isConnected) end(false);
}

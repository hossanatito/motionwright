// How the page of a graphic leaves.

/**
 * So long the empty page may take, times how slow the computer is. It takes a few hundredths of a
 * second, unless a page hangs that listens for `beforeunload`: a browser can wait for its answer for
 * ever. Engines keep their pages from that. One that gets around it goes without the empty page.
 */
const LIMIT_MS = 10_000;
/** The page before the empty one can still have said that it is loaded. The empty one is there by now. */
const SURELY_THERE_MS = 1000;

/**
 * Takes a frame off the stage and its page out of the frame, whatever the page is doing, and says when
 * it is gone. An empty page comes in its place first. If only the frame is taken away, WebView2 lets a
 * page that hangs go on for 5 to 15 seconds, and if another page of its host comes meanwhile, for good,
 * with a whole core of the processor. The empty page ended it at once. It is not of any host, so it
 * needs no process and no place in the window's policy.
 */
export function leave(
  frame: HTMLIFrameElement,
  /** Whether it has said that its page is loaded. */
  isLoaded: boolean,
  slowness: number,
  /** `isEmpty` is false if the empty page never came, so a page that hangs may go on. */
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
    place.remove();
    onGone(isEmpty);
  };
  const limit = setTimeout(() => end(false), LIMIT_MS * slowness);
  const onLoad = () => {
    if (isLoaded) end(true);
    else setTimeout(() => end(true), SURELY_THERE_MS);
  };
  frame.addEventListener("load", onLoad, { once: true });
  frame.src = "about:blank";
  // Somebody has taken it out before.
  if (!frame.isConnected) end(false);
}

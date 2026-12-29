import { TEST_PATIENCE } from "./test-patience.ts";

if (typeof window !== "undefined") {
  const { configure } = await import("@testing-library/react");
  // For `findBy…`, which gives up after a second otherwise.
  configure({ asyncUtilTimeout: TEST_PATIENCE });

  // What jsdom does not have, as far as the screens need it.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
    this.open = false;
  };
  // There is no real pointer that could be captured.
  HTMLElement.prototype.setPointerCapture ??= () => {};
  HTMLCanvasElement.prototype.getContext = () => null;
  window.matchMedia ??= (media) =>
    Object.assign(new EventTarget(), { media, matches: false }) as MediaQueryList;
}

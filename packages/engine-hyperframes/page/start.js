// Runs first in every page made from a graphic, ahead of the graphic's own scripts. page.ts sets
// `window.motionwright` to the target before it: `{ values, pictures, size, frameRate }`.
(() => {
  const VARIABLES = "data-composition-variables";
  const { values, pictures, size, frameRate } = window.motionwright;
  const framesPerSecond = frameRate.num / frameRate.den;

  /** What went wrong while the page loaded: `{ kind, message, url, line }`, by kind of trouble. */
  const problems = [];
  window.addEventListener(
    "error",
    (event) => {
      if (event instanceof ErrorEvent) {
        const { message, filename: url, lineno: line } = event;
        problems.push({ kind: "script", message, url, line });
        return;
      }
      const url = event.target.currentSrc || event.target.src || event.target.href;
      problems.push({ kind: "file", message: "This file could not be loaded.", url });
    },
    true,
  );
  window.addEventListener("unhandledrejection", ({ reason }) => {
    problems.push({ kind: "script", message: String(reason?.message ?? reason) });
  });

  // HyperFrames reads the values when the graphic first asks for them.
  window.__hfVariables = values;

  /** Swaps the path of each picture setting for that of its copy in this page's folder. */
  const placePictures = () => {
    for (const { id, type } of declaredVariables()) {
      if (type !== "image" || typeof values[id] !== "string" || values[id] === "") continue;
      if (!pictures[id]) {
        problems.push({ kind: "picture", message: `The picture "${values[id]}" is missing.` });
      }
      values[id] = pictures[id] ?? "";
    }
  };

  const declaredVariables = () => {
    try {
      const list = JSON.parse(document.documentElement.getAttribute(VARIABLES) ?? "[]");
      return Array.isArray(list) ? list.filter((item) => item && typeof item === "object") : [];
    } catch {
      return [];
    }
  };

  // HyperFrames takes a graphic's size from its source and cannot be told another. An observer is
  // called before the next script runs, so the graphic never sees the size it was written with.
  const root = () => document.querySelector("[data-composition-id]");
  let hasPictures = false;
  new MutationObserver((_changes, observer) => {
    if (!hasPictures && document.documentElement?.hasAttribute(VARIABLES)) {
      hasPictures = true;
      placePictures();
    }
    const stage = root();
    if (!stage) return;
    stage.setAttribute("data-width", size.width);
    stage.setAttribute("data-height", size.height);
    // HyperFrames moves every time it is asked for onto a frame of this rate, 30 if there is none.
    stage.setAttribute("data-fps", `${frameRate.num}/${frameRate.den}`);
    observer.disconnect();
  }).observe(document, { attributes: true, childList: true, subtree: true });

  /** What stops the graphic from being drawn, or nothing if nothing does yet. */
  const obstacle = () => {
    const missing = problems.find(({ kind }) => kind === "picture");
    if (missing || document.readyState !== "complete") return missing;
    if (!root()) {
      const message = "The page has no element with data-composition-id, so there is no graphic.";
      return { kind: "graphic", message };
    }
    return undefined;
  };

  /** How long a graphic whose script has failed may still take to get ready, in milliseconds. */
  const AFTER_A_FAULT = 2000;

  const isReady = () => window.__renderReady && window.__player;
  const wait = (milliseconds) => new Promise((done) => setTimeout(done, milliseconds));

  window.motionwright = {
    problems,

    /** Waits until any frame can be drawn. Answers with what stopped that, or nothing. */
    async ready(limit) {
      const began = performance.now();
      for (;;) {
        const problem = obstacle();
        if (problem) return problem;
        if (document.readyState === "complete" && isReady()) break;
        const cause = problems.find(({ kind }) => kind === "script");
        if (performance.now() - began > (cause ? AFTER_A_FAULT : limit)) {
          const message = "The graphic did not get ready to be drawn. Does it register a timeline?";
          return cause ?? { kind: "graphic", message };
        }
        await wait(20);
      }
      await Promise.all([...document.images].map((image) => image.decode().catch(() => {})));
      await window.motionwright.show(0);
      return undefined;
    },

    /** In frames. HyperFrames gives seconds, and 0 if it cannot tell. */
    length: () => Math.round(window.__player.getDuration() * framesPerSecond),

    async show(frame) {
      window.__player.renderSeek(frame / framesPerSecond);
      // A font is fetched when the first text that uses it is laid out, which may be only now.
      document.body.getBoundingClientRect();
      if (document.fonts.status === "loading") await document.fonts.ready;
    },

    variables: () => document.documentElement.getAttribute(VARIABLES),
  };
})();

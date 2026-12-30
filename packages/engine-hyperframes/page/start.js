// Runs first in every page made from a graphic, ahead of the graphic's own scripts. page.ts sets
// `window.motionwright` to the target before it, and to the sentences that the user may be told.
(() => {
  const VARIABLES = "data-composition-variables";
  const { values, pictures, size, frameRate, says } = window.motionwright;
  const framesPerSecond = frameRate.num / frameRate.den;

  /** The browser's own, which go on while the page's clock stands still. */
  const browser = {
    now: performance.now.bind(performance),
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
  };

  // The page's clock is the time of the frame being drawn, so whatever a graphic works out from it
  // is the same however often, and in whatever order, frames are drawn. Timers keep the real time,
  // as pages wait for things with them.
  let now = 0;
  let seed = 0;
  const setClock = (milliseconds) => {
    now = milliseconds;
    seed = Math.round(milliseconds * 1000);
  };
  performance.now = () => now;
  Date.now = () => now;
  window.Date = new Proxy(Date, {
    construct: (real, given, wanted) =>
      Reflect.construct(real, given.length ? given : [now], wanted),
    apply: () => new Date(now).toString(),
  });
  Date.prototype.constructor = Date;
  /** Mulberry32, so that a frame gets the same numbers each time it is drawn. */
  Math.random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), seed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };

  /** What asked to be called on the next animation frame, by number. */
  const asked = new Map();
  let lastNumber = 0;
  window.requestAnimationFrame = (callback) => {
    asked.set(++lastNumber, callback);
    return lastNumber;
  };
  window.cancelAnimationFrame = (number) => void asked.delete(number);
  const runAnimationFrame = () => {
    for (const [number, callback] of [...asked]) {
      // One that ran before it may have cancelled it.
      if (!asked.delete(number)) continue;
      try {
        callback(now);
      } catch (error) {
        reportError(error);
      }
    }
  };

  // The export asks Chrome itself which scripts fail: see faults.ts. What the page can tell is for
  // the preview, where nobody else does, and says why a graphic never gets ready.

  /**
   * What is wrong besides scripts: `{ kind, message, told, url, line }`. `message` is for whoever
   * mends the graphic. The user gets `told`, one of `says`, where a problem stops the graphic.
   */
  const problems = [];
  /** The scripts that have thrown: the problem in the same form, and the event that told of it. */
  const faults = [];
  /** The same for each promise that was rejected and that nothing has caught yet. */
  const rejected = new Map();
  /** A graphic says with `preventDefault()` that it has dealt with an error itself. */
  const isOpen = ({ event }) => !event.defaultPrevented;
  const UNKNOWN = "It is in a file, but the browser does not say which.";
  window.addEventListener(
    "error",
    (event) => {
      if (event instanceof ErrorEvent) {
        const { message, filename: url, lineno: line, error } = event;
        // Not a failure: it only means that there is more to lay out on the next frame.
        if (message.startsWith("ResizeObserver loop")) return;
        const place = isOwn(url) ? { url, line } : placeIn(error?.stack);
        const said = message === "Script error." ? UNKNOWN : message.replace(/^Uncaught /, "");
        faults.push({ problem: { kind: "script", message: said, ...place }, event });
        return;
      }
      const { currentSrc, src, href } = event.target;
      const url = currentSrc || src || addressOf(href?.baseVal ?? href);
      problems.push({ kind: "file", message: "This file could not be loaded.", url });
    },
    true,
  );
  window.addEventListener("unhandledrejection", (event) => {
    const { promise, reason } = event;
    const message = String(reason);
    // The same as `isStop` in faults.ts.
    const isStop =
      /^AbortError: (The play\(\) request was interrupted|The user aborted a request|Transition was skipped)/;
    if (isStop.test(message)) return;
    const problem = { kind: "script", message, ...placeIn(reason?.stack) };
    rejected.set(promise, { problem, event });
  });
  window.addEventListener("rejectionhandled", ({ promise }) => rejected.delete(promise));

  const folder = new URL(".", location.href).href;
  const added = new URL(".", document.currentScript.src).href;
  /** Whether a file is the graphic's own, rather than one that the plugin adds to its page. */
  const isOwn = (url) => url.startsWith(folder) && !url.startsWith(added);
  /** The first line of the graphic's own in an error's stack, if there is one. */
  const placeIn = (stack) => {
    for (const [, url, line] of String(stack).matchAll(/([a-z][\w+.-]*:\/\/.*?):(\d+):\d+/gi)) {
      if (isOwn(url)) return { url, line: Number(line) };
    }
    return {};
  };

  // Nothing may listen for `beforeunload`. A browser asks a page that does before it lets another
  // into its frame, and one that hangs does not answer. The browser then waits: for a second or two,
  // or for much longer while DevTools look into it. HyperFrames listens for it to tidy up, which
  // nobody needs of a page that goes. A graphic that means harm can still get around this, with
  // `<body onbeforeunload>` for one. If the empty page has not come after ten seconds, the stage takes
  // the frame away, and does not use its host again.
  const { addEventListener: listen } = window;
  window.addEventListener = function (type, ...given) {
    if (type !== "beforeunload") listen.call(this ?? window, type, ...given);
  };
  Object.defineProperty(window, "onbeforeunload", { get: () => null, set() {} });

  // Scripts that a script adds are marked as `withOpenScripts` in page.ts marks the page's own.
  const { prototype } = HTMLScriptElement;
  const source = Object.getOwnPropertyDescriptor(prototype, "src");
  Object.defineProperty(prototype, "src", {
    ...source,
    set(url) {
      this.crossOrigin ??= "anonymous";
      source.set.call(this, url);
    },
  });

  /** The whole address that a part of the page names, or just what it says if that is not one. */
  const addressOf = (text) =>
    text && URL.canParse(text, document.baseURI) ? new URL(text, document.baseURI).href : text;

  // A timer that repeats is nearly always there to move something, and it keeps real time.
  // HyperFrames calls this too.
  const startInterval = window.setInterval.bind(window);
  window.setInterval = (...given) => {
    // The first line is the error's own, and the second this function's.
    const caller = new Error().stack?.split("\n")[2] ?? "";
    if (!caller.includes(added) && !problems.some(({ kind }) => kind === "timer")) {
      problems.push({ kind: "timer", message: NO_INTERVALS, ...placeIn(caller) });
    }
    return startInterval(...given);
  };
  const NO_INTERVALS =
    "This calls setInterval, which keeps real time. Frames are drawn one by one and in any order, " +
    "so what it changes does not look the same each time. Use a CSS animation, or a " +
    "requestAnimationFrame loop that works everything out from performance.now().";

  // HyperFrames reads the values when the graphic first asks for them.
  window.__hfVariables = values;

  /** The path each picture setting had, by that of its copy in this page's folder. */
  const pictureNames = {};
  /** Swaps the path of each picture setting for that of its copy. */
  const placePictures = () => {
    for (const { id, type } of declaredVariables()) {
      if (type !== "image" || typeof values[id] !== "string" || values[id] === "") continue;
      if (pictures[id]) pictureNames[pictures[id]] = values[id];
      else {
        const message = `The picture "${values[id]}" is missing.`;
        problems.push({ kind: "picture", message, told: says.missing });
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
      return { kind: "graphic", message, told: says.empty };
    }
    return undefined;
  };

  /** How long a graphic whose script has failed may still take to get ready, in milliseconds. */
  const AFTER_A_FAULT = 2000;

  const isReady = () => window.__renderReady && window.__player;
  const wait = (milliseconds) => new Promise((done) => setTimeout(done, milliseconds));

  // How long to wait is for whoever asked to say, as the page cannot tell a slow computer from a
  // script that never ends.
  let givenUp;
  /** The problem of a page that was given up on, by what whoever did so has said, if anything. */
  const late = (message, told = message) => {
    const kind = "graphic";
    return givenUp.message
      ? { kind, message: givenUp.message, told: givenUp.message }
      : { kind, message, told };
  };
  let stopWaiting;
  let isFileAwaited = false;
  /** Waits for something until `giveUp`, then rejects with the problem that `message` tells. */
  const unlessGivenUp = (step, message, { told, isFile = false } = {}) => {
    const stopped = new Promise((_, reject) => {
      stopWaiting = () => reject(late(message, told));
    });
    isFileAwaited = isFile;
    if (givenUp) stopWaiting();
    return Promise.race([step, stopped]).finally(() => {
      stopWaiting = undefined;
      isFileAwaited = false;
    });
  };

  /** Draws a frame, all its pictures included. Rejects with what stopped it. */
  const draw = async (frame) => {
    setClock((frame / framesPerSecond) * 1000);
    window.__player.renderSeek(frame / framesPerSecond);
    runAnimationFrame();
    await unlessGivenUp(window.__hfWaitForSeekCompletion?.(), says.waits);
    // A font or a picture is fetched when the first thing that uses it is laid out, which may be
    // only now.
    document.body.getBoundingClientRect();
    if (document.fonts.status === "loading") {
      await unlessGivenUp(document.fonts.ready, says.slowFont, { isFile: true });
    }
    await loadPictures();
  };

  /** The addresses of the pictures in the frame drawn last, by what shows them. */
  let shown = new Map();

  /**
   * Waits for every picture now on show to be loaded and decoded, as Chrome would draw the frame
   * without it. One that cannot be loaded leaves a gap, which is reported where it fails.
   */
  const loadPictures = async () => {
    for (;;) {
      const found = findPictures();
      const fresh = [...found].filter(([key, url]) => shown.get(key) !== url);
      if (fresh.length === 0) break;
      for (const [key, url] of fresh) {
        const image = typeof key === "string" ? Object.assign(new Image(), { src: url }) : key;
        const decoded = image.decode().catch(() => {});
        const message = `The picture ${nameOf(url)} took too long to load.`;
        await unlessGivenUp(decoded, message, { told: says.slowPicture, isFile: true });
      }
      // Showing them may have led to more.
      shown = found;
    }
  };

  /** The style properties that can show a picture. */
  const PICTURE_STYLES = [
    "background-image",
    "border-image-source",
    "content",
    "list-style-image",
    "mask-image",
    "-webkit-mask-box-image-source",
  ];

  const findPictures = () => {
    const found = new Map();
    const search = (parent) => {
      for (const element of parent.querySelectorAll("*")) {
        if (element.shadowRoot) search(element.shadowRoot);
        // What is inside an <svg> can be used by another part of it without being shown itself.
        if (!(element.ownerSVGElement ?? element).checkVisibility()) continue;
        if (element instanceof HTMLImageElement) {
          // A lazy picture is fetched only when it is near the part of the page that can be seen.
          element.loading = "eager";
          if (element.currentSrc || element.src)
            found.set(element, element.currentSrc || element.src);
        }
        const link = element.ownerSVGElement && element.href?.baseVal;
        if (link && /^(image|feImage)$/.test(element.localName)) addAddress(found, link);
        for (const part of [undefined, "::before", "::after"]) {
          const style = getComputedStyle(element, part);
          if (part && style.content === "none") continue;
          for (const property of PICTURE_STYLES) {
            const value = style.getPropertyValue(property);
            if (!value.includes("url(")) continue;
            for (const [, address] of value.matchAll(/url\("((?:[^"\\]|\\.)*)"\)/g)) {
              addAddress(found, address.replace(/\\(.)/g, "$1"));
            }
          }
        }
      }
    };
    search(document);
    return found;
  };

  const addAddress = (found, address) => {
    // These name a part of the page itself.
    if (address.startsWith("#")) return;
    // Chrome has already left a gap for one that makes no sense.
    if (!URL.canParse(address, document.baseURI)) return;
    const { href } = new URL(address, document.baseURI);
    found.set(href, href);
  };

  /** What the graphic's source or its settings call a picture. */
  const nameOf = (url) => {
    if (!url.startsWith(folder)) return "inside the page";
    const path = url.slice(folder.length);
    const name = pictureNames[path] ?? path.replace(/(%[0-9a-f]{2})+/gi, decodeRun);
    return `"${name}"`;
  };
  /** A bare % is allowed in an address, so only what follows the rules is decoded. */
  const decodeRun = (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  };

  const asProblem = (error) =>
    error?.kind ? error : { kind: "script", message: String(error), ...placeIn(error?.stack) };

  window.motionwright = {
    says,
    problems,
    /** The scripts that have thrown, without those that the graphic has dealt with. */
    faults: () => faults.filter(isOpen),
    /** The promises that were rejected and that nothing has caught yet. */
    rejected: () => [...rejected.keys()],
    /** What is wrong with a promise that was rejected, if nothing has dealt with it since. */
    rejection(promise) {
      const fault = rejected.get(promise);
      return fault && isOpen(fault) ? fault : undefined;
    },
    browser,

    /**
     * Waits until any frame can be drawn. Answers with what stopped that, or nothing. A script may
     * have failed all the same. This and `show` wait until `giveUp` is called.
     */
    async ready() {
      givenUp = undefined;
      let began = browser.now();
      for (;;) {
        const problem = obstacle();
        if (problem) return problem;
        if (document.readyState === "complete" && isReady()) break;
        // Files may still be on their way, which is nothing that a script does.
        if (document.readyState !== "complete") began = browser.now();
        const cause = [...faults, ...rejected.values()].find(isOpen)?.problem;
        if (givenUp || (cause && browser.now() - began > AFTER_A_FAULT)) {
          return cause ?? late(says.late);
        }
        // Some pages wait for one or more of these before they start.
        setClock(0);
        runAnimationFrame();
        await wait(20);
      }
      try {
        await draw(0);
      } catch (error) {
        return asProblem(error);
      }
      return undefined;
    },

    /** Ends a `ready` or a `show`, which then says what it was waiting for, or `message`. */
    giveUp(message) {
      givenUp = { message };
      stopWaiting?.();
    },

    /** Whether files are being waited for, rather than the graphic's own scripts. */
    waitsForFiles: () => document.readyState !== "complete" || isFileAwaited,

    /** In frames. HyperFrames gives seconds, and 0 if it cannot tell. */
    length: () => Math.round(window.__player.getDuration() * framesPerSecond),

    /** Draws a frame. Answers with what stopped that, or nothing. */
    async show(frame) {
      givenUp = undefined;
      try {
        await draw(frame);
        return undefined;
      } catch (error) {
        return asProblem(error);
      }
    },

    variables: () => document.documentElement.getAttribute(VARIABLES),

    /** What a CSS transition moves, as far as can be told without drawing every frame. */
    async transition() {
      for (const element of document.querySelectorAll("body, body *")) {
        if (hasTransition(getComputedStyle(element))) {
          return element.id ? `#${element.id}` : `<${element.localName}>`;
        }
      }
      for (const sheet of document.styleSheets) {
        const found = findTransition(await rulesOf(sheet));
        if (found) return found;
      }
      return undefined;
    },
  };

  const hasTransition = (style) =>
    style.transitionProperty !== "none" && /[1-9]/.test(style.transitionDuration);

  const findTransition = (rules) => {
    for (const rule of rules) {
      if (rule.style && hasTransition(rule.style)) return rule.selectorText;
      const found = rule.cssRules && findTransition(rule.cssRules);
      if (found) return found;
    }
    return undefined;
  };

  /** A page without an address of its own may not look into a style sheet from a file. */
  const rulesOf = async (sheet) => {
    try {
      return sheet.cssRules;
    } catch {
      // One that could not be loaded is among `problems` already.
      const answer = await fetch(sheet.href).catch(() => undefined);
      if (!answer?.ok) return [];
      return (await new CSSStyleSheet().replace(await answer.text())).cssRules;
    }
  };
})();

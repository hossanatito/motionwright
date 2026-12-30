// Added to preview pages, which follow the editor's clock.
import { followHost, reportProblem } from "./follow-page.js";

/** The same as in patience.ts, in milliseconds. */
const LIMITS = { graphic: 15_000, computer: 90_000 };
/** How long a promise that was rejected may still be caught, as in faults.ts. */
const CATCH_LIMIT = 250;
const { says, ready, faults, rejected, rejection, length, show, giveUp, waitsForFiles, browser } =
  window.motionwright;

/** What the user is told. What a script said is in the description of the graphic. */
const sentence = ({ kind, told }) => (kind === "script" ? says.script : told);

let reported = 0;
/** Whether a script has thrown since this was last asked. */
const hasNewFault = () => {
  const before = reported;
  reported = faults().length;
  return reported > before;
};

/** Reports a rejected promise if nothing catches it in time. */
const watch = (promise) => {
  setTimeout(() => {
    if (rejection(promise)) reportProblem(says.script);
  }, CATCH_LIMIT);
};

/** Gives up on a `ready` or a `show` that takes too long. A render goes by patience.ts. */
const inTime = (step) => {
  const spent = { graphic: 0, computer: 0 };
  let last = browser.now();
  const timer = setInterval(() => {
    const now = browser.now();
    // More has passed if the page or the computer slept, and then nobody was slow.
    spent[waitsForFiles() ? "computer" : "graphic"] += Math.min(now - last, 1000);
    last = now;
    if (spent.computer > LIMITS.computer) giveUp(says.tooBusy);
    else if (spent.graphic > LIMITS.graphic) giveUp();
  }, 100);
  return step.finally(() => clearInterval(timer));
};

const problem = await inTime(ready());
/** What has become of the plugin's own files: see `loadAgainWithout` in page.ts. */
const files = window.motionwrightFiles;
if (files.isLeaving) {
  // The page is about to load again, and the next one says how it is.
} else if (problem) {
  // Whatever is wrong comes of a script that is missing, if the page has said that one is.
  if (!files.hasSpoken) reportProblem(sentence(problem));
} else {
  followHost({
    length: Math.max(1, length()),
    async showFrame(frame) {
      const problem = await inTime(show(frame));
      if (problem) throw new Error(sentence(problem));
      if (hasNewFault()) throw new Error(says.script);
    },
  });
  // What the graphic shows may still be of use, so the editor gets both. After `ready`, as that ends
  // what was wrong before.
  if (files.lacksStyle) reportProblem(says.tooBusy);
  if (hasNewFault()) reportProblem(says.script);
  for (const promise of rejected()) watch(promise);
  window.addEventListener("unhandledrejection", ({ promise }) => watch(promise));
}

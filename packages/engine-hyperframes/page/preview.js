// Added to preview pages, which follow the editor's clock.
import { followHost, reportProblem } from "./follow-page.js";

/** The same as in patience.ts, in milliseconds. */
const LIMITS = { graphic: 15_000, computer: 90_000 };
const TOO_BUSY =
  "The computer was too busy to load the graphic in time. The graphic itself is probably all right. Try again when fewer programs are running.";
/** How long a promise that was rejected may still be caught, as in faults.ts. */
const CATCH_LIMIT = 250;
const { ready, faults, rejected, rejection, length, show, giveUp, waitsForFiles, browser } =
  window.motionwright;

/** The message of a problem, with the file and line in the graphic's source if they are known. */
const sentence = ({ message, url, line }) => {
  const folder = new URL(".", location.href).href;
  if (!url?.startsWith(folder)) return message;
  const file = `src/${decoded(url.slice(folder.length))}`;
  return `${message} (${file}${line ? `, line ${line}` : ""})`;
};
const decoded = (path) => {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};
const failure = ({ during, problem }) => `${during} ${sentence(problem)}`;

let reported = 0;
/** The first script to have thrown since this was last asked, if one has. */
const newFault = () => {
  const found = faults();
  const fault = found[reported];
  reported = found.length;
  return fault;
};

/** Reports a rejected promise if nothing catches it in time. */
const watch = (promise) => {
  setTimeout(() => {
    const fault = rejection(promise);
    if (fault) reportProblem(failure(fault));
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
    if (spent.computer > LIMITS.computer) giveUp(TOO_BUSY);
    else if (spent.graphic > LIMITS.graphic) giveUp();
  }, 100);
  return step.finally(() => clearInterval(timer));
};

const problem = await inTime(ready());
if (problem) {
  reportProblem(sentence(problem));
} else {
  followHost({
    length: Math.max(1, length()),
    async showFrame(frame) {
      const problem = await inTime(show(frame));
      if (problem) throw new Error(sentence(problem));
      const fault = newFault();
      if (fault) throw new Error(failure(fault));
    },
  });
  // What the graphic shows may still be of use, so the editor gets both.
  const fault = newFault();
  if (fault) reportProblem(failure(fault));
  for (const promise of rejected()) watch(promise);
  window.addEventListener("unhandledrejection", ({ promise }) => watch(promise));
}

// Added to preview pages, which follow the editor's clock.
import { followHost, reportProblem } from "./follow-page.js";

const READY_LIMIT = 15_000;
/** How long a promise that was rejected may still be caught, as in faults.ts. */
const CATCH_LIMIT = 250;
const { ready, faults, rejected, rejection, length, show } = window.motionwright;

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

const problem = await ready(READY_LIMIT);
if (problem) {
  reportProblem(sentence(problem));
} else {
  followHost({
    length: Math.max(1, length()),
    async showFrame(frame) {
      const problem = await show(frame);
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

// Added to preview pages, which follow the editor's clock.
import { followHost, reportProblem } from "./follow-page.js";

const READY_LIMIT = 15_000;
const { ready, startFault, length, show } = window.motionwright;

const problem = await ready(READY_LIMIT);
if (problem) {
  reportProblem(problem.message);
} else {
  followHost({
    length: Math.max(1, length()),
    async showFrame(frame) {
      const problem = await show(frame);
      if (problem) throw new Error(problem.message);
    },
  });
  // What the graphic shows may still be of use, so the editor gets both.
  const fault = startFault();
  if (fault) reportProblem(fault.message);
}

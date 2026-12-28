import { plainEngine } from "../plain-engine/engine.js";
import { testBrokenEngine } from "./broken.js";

testBrokenEngine("is slow to cancel its last frame", {
  async render(ctx, request, job) {
    let last = false;
    const progress = (done: number, total: number) => {
      last = done === total;
      job.progress(done, total);
    };
    try {
      return await plainEngine.render(ctx, request, { ...job, progress });
    } catch (error) {
      if (last) await new Promise((done) => setTimeout(done, 6000));
      throw error;
    }
  },
});

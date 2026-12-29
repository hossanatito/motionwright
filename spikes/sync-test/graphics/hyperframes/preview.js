// Added after the composition and the HyperFrames runtime in the preview page.

import { follow, reportFailure } from "../shared/follow.js";
import { FPS } from "../shared/layout.js";

async function start() {
  await document.fonts.ready;
  const giveUpAt = performance.now() + 10_000;
  while (!(window.__renderReady && window.__player)) {
    if (performance.now() > giveUpAt) throw new Error("The HyperFrames runtime did not become ready");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  follow({
    length: Math.round(window.__player.getDuration() * FPS),
    showFrame: (frame) => window.__player.renderSeek(frame / FPS),
  });
}

start().catch(reportFailure);

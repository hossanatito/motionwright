// Runs beside the sound output. Says at which second of the output each click starts, to the sample.
// It hears what the page sends to the output, before Windows' volume and the speakers.

/** The test's click starts at 0.8, and the tone under it never passes 0.02. */
const LOUD = 0.4;
/** A click is 0.02 seconds long, and the next one starts a second later. */
const QUIET_SECONDS = 0.1;

registerProcessor(
  "click-tap",
  class extends AudioWorkletProcessor {
    #lastLoud = -Infinity;

    process([input]) {
      const samples = input?.[0] ?? [];
      for (let index = 0; index < samples.length; index++) {
        if (Math.abs(samples[index]) < LOUD) continue;
        const at = (currentFrame + index) / sampleRate;
        if (at - this.#lastLoud > QUIET_SECONDS) this.port.postMessage(at);
        this.#lastLoud = at;
      }
      return true;
    }
  },
);

export {};

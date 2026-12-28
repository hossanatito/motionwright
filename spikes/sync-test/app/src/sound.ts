// Plays the clip's sound and reads the output's own time.

import type { SoundReading } from "./clock.ts";
import { until } from "./layers.ts";

/** Sound is started a little ahead, so that its first moment is never cut off. */
const LEAD_SECONDS = 0.1;

export class Sound {
  readonly #context: AudioContext;
  readonly #buffer: AudioBuffer;
  #playing: AudioBufferSourceNode | null = null;

  private constructor(context: AudioContext, buffer: AudioBuffer) {
    this.#context = context;
    this.#buffer = buffer;
  }

  /** Resolves once the output is running and its time is moving, or rejects. */
  static async open(bytes: ArrayBuffer): Promise<Sound> {
    const context = new AudioContext();
    const sound = new Sound(context, await context.decodeAudioData(bytes));
    void context.resume().catch(() => {});
    await until(
      () => context.state === "running" && context.currentTime > 0.3,
      5_000,
      () => "The sound output did not start.",
    );
    return sound;
  }

  read = (): SoundReading => {
    const { contextTime = 0, performanceTime = 0 } = this.#context.getOutputTimestamp();
    return {
      running: this.#context.state === "running",
      outputTime: contextTime,
      outputAt: performanceTime,
      currentTime: this.#context.currentTime,
      latency: this.#context.outputLatency || this.#context.baseLatency || 0,
    };
  };

  /** The next moment of the output at which sound can be started. */
  nextStart(): number {
    return this.#context.currentTime + LEAD_SECONDS;
  }

  /** From second `clip` of the sound, at second `output` of the output. */
  play(output: number, clip: number): void {
    this.stop();
    this.#playing = this.#context.createBufferSource();
    this.#playing.buffer = this.#buffer;
    this.#playing.connect(this.#context.destination);
    this.#playing.start(output, clip);
  }

  stop(): void {
    this.#playing?.stop();
    this.#playing = null;
  }

  async close(): Promise<void> {
    await this.#context.close();
  }
}

// Plays the clip's sound and reads the output's own time.

import type { SoundReading } from "./clock.ts";
import { until } from "./layers.ts";

const TAP_ADDRESS = new URL("./click-tap.js", import.meta.url).href;

/** The part that finds the clicks could not be loaded. That says nothing about the computer's sound. */
export class ClickCheckError extends Error {}

/** Listens to what is sent to `context`'s output, beside it, and calls `onClick` with the second of each click. */
async function makeTap(context: BaseAudioContext, onClick: (at: number) => void): Promise<AudioNode> {
  let tap: AudioWorkletNode;
  try {
    await context.audioWorklet.addModule(TAP_ADDRESS);
    tap = new AudioWorkletNode(context, "click-tap");
  } catch (error) {
    throw new ClickCheckError(error instanceof Error ? error.message : String(error));
  }
  tap.port.onmessage = ({ data }) => onClick(data);
  // It gives out silence. Without a way to the output it would not be run at all.
  tap.connect(context.destination);
  return tap;
}

/** The seconds at which the clip has a click, found without any sound output. */
export async function clicksInClip(bytes: ArrayBuffer): Promise<{ clicks: number[]; seconds: number }> {
  const buffer = await new OfflineAudioContext(1, 1, 48_000).decodeAudioData(bytes);
  const context = new OfflineAudioContext(1, buffer.length, buffer.sampleRate);
  const clicks: number[] = [];
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(await makeTap(context, (at) => clicks.push(at)));
  source.start();
  await context.startRendering();
  await new Promise((resolve) => setTimeout(resolve, 100)); // for the last messages to arrive
  return { clicks, seconds: buffer.duration };
}

/** Sound is started a little ahead, so that its first moment is never cut off. */
const LEAD_SECONDS = 0.1;

export class Sound {
  readonly #context: AudioContext;
  readonly #buffer: AudioBuffer;
  #tap: AudioNode | null = null;
  #playing: AudioBufferSourceNode | null = null;
  /** The seconds of the output at which a click was sent to it, since the last `play`. */
  clicks: number[] = [];

  private constructor(context: AudioContext, buffer: AudioBuffer) {
    this.#context = context;
    this.#buffer = buffer;
  }

  /** Resolves once the output is running and its time is moving, or rejects. */
  static async open(bytes: ArrayBuffer): Promise<Sound> {
    const context = new AudioContext();
    const sound = new Sound(context, await context.decodeAudioData(bytes));
    sound.#tap = await makeTap(context, (at) => sound.clicks.push(at));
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
    this.clicks = [];
    this.#playing = this.#context.createBufferSource();
    this.#playing.buffer = this.#buffer;
    this.#playing.connect(this.#context.destination);
    this.#playing.connect(this.#tap!);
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

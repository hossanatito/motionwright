// The sound of the clips: read from WAV files in pieces, and handed to the sound output in time.
// Everything is counted in whole samples, so that one piece goes on exactly where the last ended.
import type { Clip } from "../../../apps/desktop/src/real-app.ts";
import type { SoundReading } from "./clock.ts";
import { type Ramp, rampAt } from "./schedule.ts";

export const SAMPLE_RATE = 48_000;
/** The samples in a piece: ten seconds. */
export const PIECE = 10 * SAMPLE_RATE;
const CHANNELS = 2;
const SAMPLE_BYTES = 2 * CHANNELS;
const HEAD_BYTES = 65_536;

/** The left and the right channel. */
export type Samples = [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>];

/** Where a WAV file has its samples, in bytes. Throws if they are not of the one kind we make. */
export function findSamples(head: Uint8Array): { start: number; bytes: number } {
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const name = (at: number) => String.fromCharCode(...head.subarray(at, at + 4));
  if (name(8) !== "WAVE") throw new Error("This is not a WAV file.");
  let isOurs = false;
  let largeSize = 0;
  for (let at = 12; at + 8 <= head.length; ) {
    const [part, bytes, start] = [name(at), view.getUint32(at + 4, true), at + 8];
    if (part === "fmt ") {
      const [channels, rate] = [view.getUint16(start + 2, true), view.getUint32(start + 4, true)];
      const bits = view.getUint16(start + 14, true);
      isOurs = channels === CHANNELS && rate === SAMPLE_RATE && bits === 16;
    }
    // Sizes over 4 GB do not fit in their usual place.
    if (part === "ds64") largeSize = Number(view.getBigUint64(start + 8, true));
    if (part === "data") {
      if (!isOurs) break;
      return { start, bytes: bytes === 0xffffffff && largeSize > 0 ? largeSize : bytes };
    }
    at = start + bytes + (bytes % 2);
  }
  throw new Error("This WAV file cannot be read.");
}

/** A WAV file that is fetched ten seconds at a time, and only as far as it is needed. */
export class SoundFile {
  readonly #url: string;
  readonly #pieces = new Map<number, Promise<Samples | undefined>>();
  #samples: Promise<{ start: number; end: number }> | undefined;
  /** Some addresses give only the whole file. */
  #whole: Uint8Array | undefined;

  constructor(url: string) {
    this.#url = url;
  }

  /** Nothing if the sound ends before it. */
  piece(index: number): Promise<Samples | undefined> {
    const known = this.#pieces.get(index);
    const piece = known ?? this.#fetch(index);
    // The newest go last, and only a few are kept: a piece takes 4 MB.
    this.#pieces.delete(index);
    this.#pieces.set(index, piece);
    const [oldest] = this.#pieces.keys();
    if (this.#pieces.size > 4 && oldest !== undefined) this.#pieces.delete(oldest);
    if (!known) piece.catch(() => this.#pieces.delete(index));
    return piece;
  }

  async #fetch(index: number): Promise<Samples | undefined> {
    this.#samples ??= this.#find();
    this.#samples.catch(() => {
      this.#samples = undefined;
    });
    const { start, end } = await this.#samples;
    const from = start + index * PIECE * SAMPLE_BYTES;
    const count = Math.floor((Math.min(end, from + PIECE * SAMPLE_BYTES) - from) / SAMPLE_BYTES);
    if (count <= 0) return undefined;
    const bytes = await this.#read(from, from + count * SAMPLE_BYTES);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const samples: Samples = [new Float32Array(count), new Float32Array(count)];
    for (const [channel, values] of samples.entries()) {
      for (let n = 0; n < count; n++) {
        values[n] = view.getInt16((n * CHANNELS + channel) * 2, true) / 32768;
      }
    }
    return samples;
  }

  async #find() {
    const { bytes, total } = await this.#ask(0, HEAD_BYTES);
    const { start, bytes: length } = findSamples(bytes);
    return { start, end: Math.min(start + length, total) };
  }

  async #read(from: number, to: number): Promise<Uint8Array> {
    if (this.#whole) return this.#whole.subarray(from, to);
    const all = new Uint8Array(to - from);
    let filled = 0;
    while (filled < all.length) {
      const { bytes } = await this.#ask(from + filled, to);
      if (bytes.length === 0) throw new Error("The sound ended too soon.");
      all.set(bytes.subarray(0, all.length - filled), filled);
      filled += bytes.length;
    }
    return all;
  }

  /** Gives what comes, which can be less than was asked for. */
  async #ask(from: number, to: number): Promise<{ bytes: Uint8Array; total: number }> {
    const response = await fetch(this.#url, { headers: { Range: `bytes=${from}-${to - 1}` } });
    if (!response.ok) throw new Error("The sound could not be read.");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (response.status !== 206) {
      this.#whole = bytes;
      return { bytes: bytes.subarray(from, to), total: bytes.length };
    }
    const total = Number(response.headers.get("Content-Range")?.split("/")[1]);
    return { bytes, total: Number.isFinite(total) ? total : Infinity };
  }
}

/** A stretch of one piece, and the sample of the timeline where it starts. */
export interface Part {
  piece: number;
  offset: number;
  start: number;
  length: number;
}

const sampleAt = (frame: number, framesPerSecond: number) =>
  Math.round((frame / framesPerSecond) * SAMPLE_RATE);

/** What to play for a clip. Its file is made at the clip's speed already. */
export function partsOf(clip: Clip, framesPerSecond: number): Part[] {
  const begin = sampleAt(clip.start, framesPerSecond);
  const end = sampleAt(clip.start + clip.length, framesPerSecond);
  const first = sampleAt((clip.trimStart * 100) / clip.speedPercent, framesPerSecond);
  const parts: Part[] = [];
  for (let start = begin; start < end; ) {
    const place = first + start - begin;
    const [piece, offset] = [Math.floor(place / PIECE), place % PIECE];
    const length = Math.min(PIECE - offset, end - start);
    parts.push({ piece, offset, start, length });
    start += length;
  }
  return parts;
}

/** Pieces are fetched and handed over this long before they are heard. */
const AHEAD_SECONDS = 12;
/** Before playing starts, less will do: the rest comes while the first is heard. */
const AHEAD_WHEN_STILL_SECONDS = 2;
/** Sound that starts or stops in the middle goes up or down this fast, so that it does not click. */
const SOFT_SECONDS = 0.005;
/** Sound cannot start at once: the output has taken what comes next already. */
const SOONEST_SECONDS = 0.1;
/** Playing starts this much after it is asked for, so that its first moment is not cut off. */
export const LEAD_SECONDS = 0.12;

/** The sound of one clip that is near the playhead. */
export class ClipSound {
  readonly #context: BaseAudioContext;
  readonly #file: Promise<SoundFile>;
  readonly #parts: Part[];
  readonly #ramps: Ramp[];
  readonly #framesPerSecond: number;
  readonly #onLoad: () => void;
  readonly #onProblem: () => void;
  readonly #ready = new Map<number, AudioBuffer>();
  readonly #asked = new Set<number>();
  readonly #volume: GainNode;
  /** What is playing or going to, by the piece it plays. */
  #playing = new Map<number, { source: AudioBufferSourceNode; gate: GainNode }>();
  #rampNodes: GainNode[] = [];
  /** The sample of the output at which the timeline's first is heard, while it plays. */
  #zero: number | undefined;
  /** The sample of the timeline that playing started from. */
  #from = 0;
  #isClosed = false;

  constructor(
    context: BaseAudioContext,
    file: Promise<SoundFile>,
    clip: Clip,
    {
      framesPerSecond,
      ramps,
      onLoad,
      onProblem,
    }: { framesPerSecond: number; ramps: Ramp[]; onLoad: () => void; onProblem: () => void },
  ) {
    this.#context = context;
    this.#file = file;
    this.#parts = partsOf(clip, framesPerSecond);
    this.#ramps = ramps;
    this.#framesPerSecond = framesPerSecond;
    this.#onLoad = onLoad;
    this.#onProblem = onProblem;
    this.#volume = context.createGain();
    this.#volume.gain.value = clip.volumePercent / 100;
    this.#volume.connect(context.destination);
  }

  setVolume(percent: number): void {
    this.#volume.gain.setTargetAtTime(percent / 100, this.#context.currentTime, SOFT_SECONDS);
  }

  /** Fetches what playing from this second of the timeline would need first. */
  prepare(second: number): void {
    this.#fetch(second * SAMPLE_RATE, AHEAD_WHEN_STILL_SECONDS);
  }

  /**
   * Plays what comes after a second of the timeline. The timeline's first sample is heard at
   * `zero` seconds of the output, which is mostly long past.
   */
  play(zero: number, from: number): void {
    this.stop();
    this.#from = Math.round(from * SAMPLE_RATE);
    this.#zero = Math.round(zero * SAMPLE_RATE);
    let next: AudioNode = this.#volume;
    for (const ramp of this.#ramps) {
      const node = this.#context.createGain();
      this.#setRamp(node.gain, ramp, this.#zero / SAMPLE_RATE);
      node.connect(next);
      this.#rampNodes.push(node);
      next = node;
    }
    this.tick();
  }

  #setRamp(gain: AudioParam, ramp: Ramp, zero: number): void {
    const at = (frame: number) => zero + frame / this.#framesPerSecond;
    const now = this.#context.currentTime;
    const from = Math.max(now, at(ramp.start));
    const level = rampAt(ramp, (from - zero) * this.#framesPerSecond);
    gain.value = level;
    if (at(ramp.end) <= now) return;
    gain.setValueAtTime(level, from);
    gain.linearRampToValueAtTime(ramp.to, at(ramp.end));
  }

  /** Hands over what is there, and fetches what is needed next. Call it a few times a second. */
  tick(): void {
    if (this.#zero === undefined) return;
    const now = this.#context.currentTime * SAMPLE_RATE - this.#zero;
    this.#fetch(now, AHEAD_SECONDS);
    for (const part of this.#parts) {
      const buffer = this.#ready.get(part.piece);
      if (buffer && !this.#playing.has(part.piece)) this.#start(part, buffer, now);
      // It is over, so its memory can go.
      if (part.start + part.length < now - SAMPLE_RATE) this.#ready.delete(part.piece);
    }
  }

  #start({ piece, offset, start, length }: Part, buffer: AudioBuffer, now: number): void {
    const zero = this.#zero ?? 0;
    const soonest = Math.max(this.#from, Math.ceil(now + SOONEST_SECONDS * SAMPLE_RATE));
    const late = Math.max(0, soonest - start);
    // The file can also be shorter than the clip.
    const count = Math.min(length, buffer.length - offset) - late;
    if (count <= 0) return;
    const source = this.#context.createBufferSource();
    const gate = this.#context.createGain();
    source.buffer = buffer;
    source.connect(gate).connect(this.#rampNodes.at(-1) ?? this.#volume);
    const at = (zero + start + late) / SAMPLE_RATE;
    if (late > 0) {
      gate.gain.setValueAtTime(0, at);
      gate.gain.linearRampToValueAtTime(1, at + SOFT_SECONDS);
    }
    source.start(at, (offset + late) / SAMPLE_RATE, count / SAMPLE_RATE);
    source.onended = () => gate.disconnect();
    this.#playing.set(piece, { source, gate });
  }

  #fetch(now: number, aheadSeconds: number): void {
    for (const { piece, start, length } of this.#parts) {
      const isWanted = start < now + aheadSeconds * SAMPLE_RATE && start + length > now;
      if (!isWanted || this.#asked.has(piece) || this.#ready.has(piece)) continue;
      this.#asked.add(piece);
      void this.#load(piece);
    }
  }

  async #load(piece: number): Promise<void> {
    try {
      const samples = await (await this.#file).piece(piece);
      if (this.#isClosed) return;
      this.#onLoad();
      if (!samples) return;
      const length = samples[0].length;
      const buffer = this.#context.createBuffer(CHANNELS, length, SAMPLE_RATE);
      for (const [channel, values] of samples.entries()) buffer.copyToChannel(values, channel);
      this.#ready.set(piece, buffer);
      this.#asked.delete(piece);
      this.tick();
    } catch {
      // It stays asked for, so it is not tried on and on.
      if (!this.#isClosed) this.#onProblem();
    }
  }

  stop(): void {
    const now = this.#context.currentTime;
    for (const { source, gate } of this.#playing.values()) {
      gate.gain.cancelScheduledValues(now);
      gate.gain.setTargetAtTime(0, now, SOFT_SECONDS / 4);
      source.stop(now + SOFT_SECONDS);
    }
    const nodes = this.#rampNodes;
    if (nodes.length > 0) setTimeout(() => nodes.map((node) => node.disconnect()), 100);
    this.#playing = new Map();
    this.#rampNodes = [];
    this.#zero = undefined;
  }

  close(): void {
    this.stop();
    this.#isClosed = true;
    this.#ready.clear();
    setTimeout(() => this.#volume.disconnect(), 100);
  }
}

/** While nothing plays for this long the output is let go, because it keeps the computer awake. */
const REST_AFTER_MS = 5000;

/** The computer's sound output. */
export class SoundOutput {
  readonly context = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: "playback" });
  #rest: ReturnType<typeof setTimeout> | undefined;
  #before = -1;

  read = (): SoundReading => {
    const { contextTime = 0, performanceTime = 0 } = this.context.getOutputTimestamp();
    const { currentTime, outputLatency, baseLatency } = this.context;
    return {
      running: this.context.state === "running",
      ...{ outputTime: contextTime, outputAt: performanceTime, currentTime },
      latency: outputLatency || baseLatency || 0,
    };
  };

  /** Whether sound can start now. Asks for that, so ask again soon if not. */
  wake(): boolean {
    clearTimeout(this.#rest);
    if (this.context.state !== "running") {
      this.#before = -1;
      this.context.resume().catch(() => {});
      return false;
    }
    // Right after a rest its time stands still for a moment, and what it reports is old.
    const { currentTime } = this.context;
    const isMoving = this.#before >= 0 && currentTime > this.#before;
    if (this.#before < 0) this.#before = currentTime;
    return isMoving;
  }

  rest(): void {
    clearTimeout(this.#rest);
    this.#rest = setTimeout(() => {
      this.#before = -1;
      this.context.suspend().catch(() => {});
    }, REST_AFTER_MS);
  }

  close(): void {
    clearTimeout(this.#rest);
    this.context.close().catch(() => {});
  }
}

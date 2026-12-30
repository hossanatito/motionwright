// The sound of the clips: read from WAV files in pieces, and handed to the sound output in time.
// Everything is counted in whole samples, so that one piece goes on exactly where the last ended.
import type { Clip } from "../../../apps/desktop/src/real-app.ts";
import type { SoundReading } from "./clock.ts";
import { type Ramp, rampAt } from "./schedule.ts";
import { Tries } from "./tries.ts";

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

/** A piece takes nearly 4 MB. */
const MEMORY_BYTES = 100_000_000;
/** A request that has not been answered by then is given up, or its sound would never come. */
const ANSWER_MS = 8000;

interface Piece {
  samples: Promise<Samples | undefined>;
  bytes: number;
  /** How many clips need it now. */
  holders: number;
  forget(): void;
}

/** One limit for the pieces of all files. Those that a clip needs now stay, whatever the limit. */
export class SoundMemory {
  bytes = 0;
  readonly #limit: number;
  /** Those that were not needed for longest come first. */
  readonly #pieces = new Set<Piece>();

  constructor(limit = MEMORY_BYTES) {
    this.#limit = limit;
  }

  keep(piece: Piece): void {
    if (this.#pieces.delete(piece)) this.bytes -= piece.bytes;
    this.#pieces.add(piece);
    this.bytes += piece.bytes;
    for (const one of this.#pieces) {
      if (this.bytes <= this.#limit) return;
      if (one.holders === 0) this.drop(one);
    }
  }

  drop(piece: Piece): void {
    if (this.#pieces.delete(piece)) this.bytes -= piece.bytes;
    piece.forget();
  }
}

/** A piece that stays in the memory until it is released. */
export interface Held {
  /** Nothing if the sound ends before it. */
  samples: Promise<Samples | undefined>;
  release(): void;
}

/** A WAV file that is fetched ten seconds at a time, and only as far as it is needed. */
export class SoundFile {
  readonly #url: string;
  readonly #memory: SoundMemory;
  readonly #pieces = new Map<number, Piece>();
  #samples: Promise<{ start: number; end: number }> | undefined;
  /** Some addresses give only the whole file. Those of the app never do. */
  #whole: Uint8Array | undefined;

  constructor(url: string, memory = new SoundMemory()) {
    this.#url = url;
    this.#memory = memory;
  }

  hold(index: number): Held {
    const piece = this.#pieces.get(index) ?? this.#load(index);
    piece.holders++;
    let isHeld = true;
    return {
      samples: piece.samples,
      release: () => {
        if (!isHeld) return;
        isHeld = false;
        piece.holders--;
        if (this.#pieces.get(index) === piece && piece.bytes > 0) this.#memory.keep(piece);
      },
    };
  }

  async piece(index: number): Promise<Samples | undefined> {
    const { samples, release } = this.hold(index);
    return samples.finally(release);
  }

  /** The file is no longer the same. */
  forget(): void {
    for (const piece of this.#pieces.values()) this.#memory.drop(piece);
  }

  #load(index: number): Piece {
    const samples = this.#fetch(index);
    const forget = () => {
      if (this.#pieces.get(index) === piece) this.#pieces.delete(index);
    };
    const piece: Piece = { samples, bytes: 0, holders: 0, forget };
    this.#pieces.set(index, piece);
    samples.then((loaded) => {
      if (!loaded || this.#pieces.get(index) !== piece) return;
      piece.bytes = loaded[0].byteLength + loaded[1].byteLength;
      this.#memory.keep(piece);
    }, forget);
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
    const giveUp = new AbortController();
    const late = setTimeout(() => giveUp.abort(), ANSWER_MS);
    const { response, bytes } = await this.#fetchAll(from, to, giveUp.signal).finally(() =>
      clearTimeout(late),
    );
    if (response.status !== 206) {
      this.#whole = bytes;
      return { bytes: bytes.subarray(from, to), total: bytes.length };
    }
    const total = Number(response.headers.get("Content-Range")?.split("/")[1]);
    return { bytes, total: Number.isFinite(total) ? total : Infinity };
  }

  async #fetchAll(from: number, to: number, signal: AbortSignal) {
    const headers = { Range: `bytes=${from}-${to - 1}` };
    const response = await fetch(this.#url, { headers, signal });
    if (!response.ok) throw new Error("The sound could not be read.");
    return { response, bytes: new Uint8Array(await response.arrayBuffer()) };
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
const TAKEN_SECONDS = 0.05;
/** Sound that is too late for its place starts so much later, to be there in time for certain. */
const SOONEST_SECONDS = 0.1;
/**
 * Playing starts this much after it is asked for, so that its first moment is not cut off. The time of
 * the output goes on while the pieces are handed over.
 */
export const LEAD_SECONDS = 0.12;

/** A piece that the clip needs now. */
interface Needed {
  /** Nothing before it has come, and also if the sound ends before it. */
  samples?: Samples;
  hasCome: boolean;
  isOver: boolean;
  release(): void;
}

/** The sound of one clip that is near the playhead. */
export class ClipSound {
  readonly #context: BaseAudioContext;
  readonly #file: Promise<SoundFile>;
  readonly #parts: Part[];
  readonly #ramps: Ramp[];
  readonly #framesPerSecond: number;
  readonly #onChange: () => void;
  readonly #needed = new Map<number, Needed>();
  /** The pieces that could not be fetched. */
  readonly #failed = new Map<number, Tries>();
  readonly #volume: GainNode;
  /**
   * What is playing or going to, by the piece it plays. One that has ended leaves nothing, because
   * its samples take room for as long as somebody knows it.
   */
  #playing = new Map<number, { source: AudioBufferSourceNode; gate: GainNode } | undefined>();
  #rampNodes: GainNode[] = [];
  /** The sample of the output at which the timeline's first is heard, while it plays. */
  #zero: number | undefined;
  /** The sample of the timeline that playing started from. */
  #from = 0;
  /** Some of its sound has come. */
  hasCome = false;

  /** `onChange` is called when some of its sound has come, or could not be fetched. */
  constructor(
    context: BaseAudioContext,
    file: Promise<SoundFile>,
    clip: Clip,
    {
      framesPerSecond,
      ramps,
      onChange,
    }: { framesPerSecond: number; ramps: Ramp[]; onChange: () => void },
  ) {
    this.#context = context;
    this.#file = file;
    this.#parts = partsOf(clip, framesPerSecond);
    this.#ramps = ramps;
    this.#framesPerSecond = framesPerSecond;
    this.#onChange = onChange;
    this.#volume = context.createGain();
    this.#volume.gain.value = clip.volumePercent / 100;
    this.#volume.connect(context.destination);
  }

  /** Sound that is needed now cannot be fetched, however often it is tried. */
  get isBroken(): boolean {
    return [...this.#failed.values()].some(({ isBroken }) => isBroken);
  }

  /** Whether what is to be heard at this second of the timeline has yet to come. */
  isMissing(second: number): boolean {
    const at = second * SAMPLE_RATE;
    const part = this.#parts.find(({ start, length }) => at >= start && at < start + length);
    if (!part || this.#playing.has(part.piece)) return false;
    return this.#needed.get(part.piece)?.hasCome !== true;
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
      const samples = this.#needed.get(part.piece)?.samples;
      if (samples && !this.#playing.has(part.piece)) this.#start(part, samples);
    }
  }

  #start({ piece, offset, start, length }: Part, samples: Samples): void {
    const zero = this.#zero ?? 0;
    // The file can also be shorter than the clip.
    const end = start + Math.min(length, samples[0].length - offset);
    const now = () => this.#context.currentTime * SAMPLE_RATE - zero;
    if (end <= Math.max(this.#from, now())) return;
    const buffer = this.#context.createBuffer(CHANNELS, samples[0].length, SAMPLE_RATE);
    for (const [channel, values] of samples.entries()) buffer.copyToChannel(values, channel);
    // Copying takes a while, so the time is looked at again.
    const taken = now() + TAKEN_SECONDS * SAMPLE_RATE;
    const first = Math.max(this.#from, start);
    const behind = (SOONEST_SECONDS - TAKEN_SECONDS) * SAMPLE_RATE;
    const late = (first >= taken ? first : Math.ceil(taken + behind)) - start;
    const count = end - start - late;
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
    const playing = { source, gate };
    source.onended = () => {
      gate.disconnect();
      if (this.#playing.get(piece) === playing) this.#playing.set(piece, undefined);
    };
    this.#playing.set(piece, playing);
  }

  #fetch(now: number, aheadSeconds: number): void {
    const ahead = now + aheadSeconds * SAMPLE_RATE;
    const isNeeded = ({ start, length }: Part) => start < ahead && start + length > now;
    const pieces = new Set(this.#parts.filter(isNeeded).map(({ piece }) => piece));
    for (const piece of this.#needed.keys()) if (!pieces.has(piece)) this.#release(piece);
    for (const piece of this.#failed.keys()) if (!pieces.has(piece)) this.#failed.delete(piece);
    for (const piece of pieces) {
      if (this.#needed.has(piece)) continue;
      const failed = this.#failed.get(piece);
      if (!failed || failed.mustTry(performance.now())) void this.#load(piece);
    }
  }

  async #load(piece: number): Promise<void> {
    const needed: Needed = { hasCome: false, isOver: false, release() {} };
    this.#needed.set(piece, needed);
    try {
      const file = await this.#file;
      if (needed.isOver) return;
      const held = file.hold(piece);
      needed.release = held.release;
      const samples = await held.samples;
      if (needed.isOver) return;
      needed.samples = samples;
      needed.hasCome = true;
      this.hasCome = true;
      this.#failed.delete(piece);
      this.#onChange();
      this.tick();
    } catch {
      if (needed.isOver) return;
      this.#release(piece);
      const failed = this.#failed.get(piece) ?? new Tries();
      this.#failed.set(piece, failed);
      failed.failed(performance.now());
      this.#onChange();
    }
  }

  #release(piece: number): void {
    const needed = this.#needed.get(piece);
    if (!needed) return;
    this.#needed.delete(piece);
    needed.isOver = true;
    needed.release();
  }

  stop(): void {
    const now = this.#context.currentTime;
    for (const playing of this.#playing.values()) {
      if (!playing) continue;
      const { source, gate } = playing;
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
    for (const piece of this.#needed.keys()) this.#release(piece);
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

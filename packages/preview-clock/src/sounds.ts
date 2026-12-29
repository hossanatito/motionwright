// The sound of all clips near the playhead.
import type { Clip, MediaId, Project, ProjectState } from "../../../apps/desktop/src/real-app.ts";
import { type NearClip, rampsOf } from "./schedule.ts";
import { ClipSound, SoundFile, type SoundOutput } from "./sound.ts";
import type { PreviewSource } from "./stage.ts";

/** Only then is the user told that a sound is still being made. */
const LONG_WAIT_MS = 1000;

interface Near {
  /** Everything about it that cannot be changed while it is heard. */
  shape: string;
  volume: number;
  sound: ClipSound;
  /** Since when its file is waited for. */
  waitingSince: number | undefined;
  problem: string | undefined;
  /** Some of its sound has come. */
  isThere: boolean;
}

export class Sounds {
  readonly output: SoundOutput;
  readonly #app: PreviewSource;
  readonly #onChange: () => void;
  readonly #files = new Map<string, Promise<SoundFile>>();
  readonly #near = new Map<string, Near>();
  /** Where the timeline's start is in the output's time, and from where on it plays. */
  #playing: { zero: number; from: number } | undefined;

  constructor(app: PreviewSource, output: SoundOutput, onChange: () => void) {
    this.output = output;
    this.#app = app;
    this.#onChange = onChange;
  }

  /** The clips near the playhead, of a project that may have changed. `from` is where it is now. */
  update({ folder, project }: ProjectState, clips: NearClip[], fromSecond: number): void {
    const heard = clips.filter(({ clip, trackIndex }) => isHeard(project, clip, trackIndex));
    const ids = new Set(heard.map(({ clip }) => clip.id));
    for (const [id, { sound }] of this.#near) {
      if (ids.has(id)) continue;
      sound.close();
      this.#near.delete(id);
    }
    const framesPerSecond = project.frameRate.num / project.frameRate.den;
    for (const { clip, trackIndex } of heard) {
      if (clip.source.type !== "media") continue;
      const { mediaId } = clip.source;
      const { start, length, trimStart, speedPercent, volumePercent } = clip;
      const ramps = rampsOf(clip, project.tracks[trackIndex]?.clips ?? []);
      const place = [folder, mediaId, start, length, trimStart, speedPercent, framesPerSecond];
      const shape = JSON.stringify([place, ramps]);
      const known = this.#near.get(clip.id);
      if (known?.shape === shape) {
        if (known.volume !== volumePercent) known.sound.setVolume(volumePercent);
        known.volume = volumePercent;
        continue;
      }
      known?.sound.close();
      const file = this.#file(folder, mediaId, speedPercent);
      const near: Near = {
        ...{ shape, volume: volumePercent, waitingSince: performance.now(), problem: undefined },
        isThere: false,
        sound: new ClipSound(this.output.context, file, clip, {
          ...{ framesPerSecond, ramps },
          onLoad: () => {
            near.isThere = true;
            this.#onChange();
          },
          onProblem: () => {
            near.problem ??= "The sound of this clip cannot be played.";
            this.#onChange();
          },
        }),
      };
      this.#near.set(clip.id, near);
      file.then(
        () => {
          near.waitingSince = undefined;
          this.#onChange();
        },
        (error) => {
          near.waitingSince = undefined;
          if (error instanceof Error && error.message !== "") near.problem = error.message;
          this.#onChange();
        },
      );
      if (this.#playing) near.sound.play(this.#playing.zero, fromSecond);
      else near.sound.prepare(fromSecond);
    }
  }

  #file(folder: string, mediaId: MediaId, speedPercent: number): Promise<SoundFile> {
    const name = JSON.stringify([folder, mediaId, speedPercent]);
    const known = this.#files.get(name);
    if (known) return known;
    const file = this.#app.soundUrl(mediaId, speedPercent).then((url) => new SoundFile(url));
    this.#files.set(name, file);
    // It can be there the next time.
    file.catch(() => this.#files.delete(name));
    return file;
  }

  /** The file has changed, or its sound has only now been made. */
  changed(mediaId: MediaId): void {
    for (const name of this.#files.keys()) {
      if ((JSON.parse(name) as string[])[1] === mediaId) this.#files.delete(name);
    }
    for (const [id, { shape, problem, sound }] of this.#near) {
      if (problem === undefined || (JSON.parse(shape) as string[][])[0]?.[1] !== mediaId) continue;
      sound.close();
      this.#near.delete(id);
    }
  }

  /** The timeline's first moment is heard at `zero` seconds of the output. */
  play(zero: number, from: number): void {
    this.#playing = { zero, from };
    for (const { sound } of this.#near.values()) sound.play(zero, from);
  }

  stop(): void {
    this.#playing = undefined;
    for (const { sound } of this.#near.values()) sound.stop();
  }

  /** Call it a few times a second, with where the playhead is. */
  tick(second: number): void {
    for (const { sound } of this.#near.values()) {
      if (this.#playing) sound.tick();
      else sound.prepare(second);
    }
  }

  problemOf(clip: Clip): string | undefined {
    return this.#near.get(clip.id)?.problem;
  }

  /** Whether it should be heard, and has not come yet. */
  isWaiting(clip: Clip): boolean {
    return this.#near.get(clip.id)?.isThere === false;
  }

  noteOf(clip: Clip, now: number): string | undefined {
    const since = this.#near.get(clip.id)?.waitingSince;
    const isLong = since !== undefined && now - since > LONG_WAIT_MS;
    return isLong ? "Getting the sound of this clip ready." : undefined;
  }

  close(): void {
    for (const { sound } of this.#near.values()) sound.close();
    this.#near.clear();
    this.output.close();
  }
}

function isHeard(project: Project, { source }: Clip, trackIndex: number): boolean {
  if (source.type !== "media" || project.tracks[trackIndex]?.muted) return false;
  return project.media.some(({ id, hasAudio }) => id === source.mediaId && hasAudio);
}

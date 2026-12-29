// The files `fake-app.ts` gives the window: three from the launch video, and made-up ones for what
// Rust would have made from them.
import clipUrl from "../../../crates/mw-project/tests/fixtures/launch-video/media/clip.mp4?url";
import logoUrl from "../../../crates/mw-project/tests/fixtures/launch-video/media/logo.png?url";
import renderedUrl from "./fake-graphic.webm?url";
import type { FrameRate, Graphic, MediaItem, MediaView, Strip } from "./real-app.ts";

/**
 * A transparent video of 4 seconds that every rendered graphic gets. Like the live page it has a
 * box that moves for 30 frames, with "Rendered" and the frame in it.
 */
export { renderedUrl };

const SAMPLE_RATE = 48000;

/** What the window gets to see of an item. Every video is the same clip, and every picture too. */
export function viewOf(item: MediaItem, rate: FrameRate): MediaView {
  return {
    preparing: false,
    videoUrl: item.kind === "video" ? clipUrl : null,
    pictureUrl: item.kind === "image" ? logoUrl : null,
    strip: item.kind === "video" ? drawStrip(item, rate) : null,
    peaksUrl: item.hasAudio ? drawPeaks(secondsOf(item, rate)) : null,
  };
}

function secondsOf(item: MediaItem, rate: FrameRate): number {
  return ((item.length ?? 0) * rate.den) / rate.num;
}

/** One numbered picture for each second, ten in a row. */
function drawStrip(item: MediaItem, rate: FrameRate): Strip {
  const [width, height, columns] = [213, 120, 10];
  const count = Math.max(1, Math.ceil(secondsOf(item, rate)));
  const pictures = Array.from({ length: count }, (_, n) => {
    const [x, y] = [(n % columns) * width, Math.floor(n / columns) * height];
    return `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="hsl(${n * 40} 30% 35%)"/>
      <text x="${x + width / 2}" y="${y + 75}" text-anchor="middle">${n}</text>`;
  });
  const [across, down] = [Math.min(count, columns) * width, Math.ceil(count / columns) * height];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${across}" height="${down}"
    fill="white" font-family="sans-serif" font-size="48">${pictures.join("")}</svg>`;
  return {
    url: `data:image/svg+xml,${encodeURIComponent(svg)}`,
    everyFrames: Math.round(rate.num / rate.den),
    ...{ width, height },
  };
}

/** Loud at each whole second, where `makeSound` has a click, and quiet between. */
function drawPeaks(seconds: number): string {
  const peaks = Array.from({ length: Math.round(seconds * 100) }, (_, n) =>
    n % 100 < 2 ? 255 : 40,
  );
  return `data:application/octet-stream;base64,${btoa(String.fromCharCode(...peaks))}`;
}

/**
 * A WAV file, silent but for a short click at each whole second of the source. The clicks keep
 * their pitch at every speed.
 */
export function makeSound(item: MediaItem, rate: FrameRate, speedPercent: number): Blob {
  const speed = speedPercent / 100;
  const seconds = secondsOf(item, rate);
  const moments = Math.round((seconds / speed) * SAMPLE_RATE);
  const sound = new Int16Array(moments * 2);
  for (let second = 0; second < seconds; second++) {
    const start = Math.round((second / speed) * SAMPLE_RATE);
    for (let n = 0; n < SAMPLE_RATE / 50 && start + n < moments; n++) {
      const fade = 1 - n / (SAMPLE_RATE / 50);
      const value = Math.sin((2 * Math.PI * 1000 * n) / SAMPLE_RATE) * fade * 12000;
      sound.fill(value, (start + n) * 2, (start + n) * 2 + 2);
    }
  }
  return new Blob([wavHeader(sound.byteLength), sound], { type: "audio/wav" });
}

function wavHeader(bytes: number): ArrayBuffer {
  const [channels, sampleBytes] = [2, 2];
  const header = new DataView(new ArrayBuffer(44));
  const write = (at: number, text: string) => {
    for (const [n, letter] of [...text].entries()) header.setUint8(at + n, letter.charCodeAt(0));
  };
  write(0, "RIFF");
  header.setUint32(4, 36 + bytes, true);
  write(8, "WAVEfmt ");
  header.setUint32(16, 16, true); // the length of what describes the sound
  header.setUint16(20, 1, true); // plain samples
  header.setUint16(22, channels, true);
  header.setUint32(24, SAMPLE_RATE, true);
  header.setUint32(28, SAMPLE_RATE * channels * sampleBytes, true);
  header.setUint16(32, channels * sampleBytes, true);
  header.setUint16(34, sampleBytes * 8, true);
  write(36, "data");
  header.setUint32(40, bytes, true);
  return header.buffer;
}

/**
 * The address of a page that shows a graphic's first words and the frame it is at. It speaks the
 * messages in `docs/agreements/engine-interface.md`.
 */
export function drawGraphic({ name, length, settings, values }: Graphic): string {
  const setting = settings.find(({ type }) => type === "text");
  const words = String(setting ? (values[setting.id] ?? setting.default) : name);
  // "<" is escaped so that no words can end the script early.
  const json = JSON.stringify(words).replaceAll("<", "\\u003c");
  const page = `<!doctype html><meta charset="utf-8">
<style>
  body { margin: 0; font: 8vmin sans-serif; color: white; }
  p { position: absolute; top: 60vh; margin: 0; padding: 2vmin; background: #5a6690; }
</style>
<p></p>
<script>
  const text = document.querySelector("p");
  const say = (message) => parent.postMessage({ mw: 1, ...message }, "*");
  addEventListener("message", ({ source, data }) => {
    if (source !== parent || data?.mw !== 1 || data.type !== "show") return;
    const frame = Math.min(data.frame, ${length} - 1);
    text.textContent = ${json} + " · " + frame;
    text.style.left = Math.min(frame, 30) / 3 + "vw";
    requestAnimationFrame(() => setTimeout(() => say({ type: "shown", frame })));
  });
  say({ type: "ready", length: ${length} });
</script>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(page)}`;
}

// Stand-in footage: a slowly turning colour field with a grid and two moving
// shapes, with its frame number burned in as a marker and in digits.

import { mkdir } from "node:fs/promises";
import path from "node:path";

import { FPS, HEIGHT, MARKERS, WIDTH } from "../graphics/shared/layout.js";
import { MARKER_BITS, MARKER_SQUARE } from "../graphics/shared/marker.js";
import { BT709_FILTER, BT709_TAGS, FONT_FOLDER, ffmpeg, isMain, readOptions } from "./lib.mjs";

const FONT = "inter-latin-700-normal.woff";

export async function makeFootage({ seconds, out }) {
  await mkdir(out, { recursive: true });
  const { x, y } = MARKERS.footage;
  const square = (index, colour, when) =>
    `drawbox=x=${x + index * MARKER_SQUARE}:y=${y}:w=${MARKER_SQUARE}:h=${MARKER_SQUARE}:c=${colour}:t=fill${when ? `:enable='${when}'` : ""}`;

  const marker = [
    square(0, "white"),
    ...Array.from({ length: MARKER_BITS + 1 }, (_, index) => square(index + 1, "black")),
    ...Array.from({ length: MARKER_BITS }, (_, index) =>
      square(index + 1, "white", `mod(floor(n/${2 ** (MARKER_BITS - 1 - index)}),2)`),
    ),
  ];

  const graph = [
    `gradients=s=${WIDTH}x${HEIGHT}:r=${FPS}:n=4:c0=0x2f7f93:c1=0xd9a05b:c2=0x5a4f8a:c3=0x9cc3a0:x0=0:y0=0:x1=${WIDTH}:y1=${HEIGHT}:speed=0.008:seed=7,format=gbrp,drawgrid=w=120:h=120:t=2:c=white@0.25[field]`,
    `color=c=0xf4efe6:s=36x${HEIGHT}:r=${FPS},format=gbrp[bar]`,
    `color=c=0x1c2430:s=150x150:r=${FPS},format=gbrp[box]`,
    `[field][bar]overlay=x='mod(n*12,${WIDTH})':y=0:format=gbrp[a]`,
    `[a][box]overlay=x='(W-w)/2+700*sin(n/40)':y='(H-h)/2+330*cos(n/27)':format=gbrp[b]`,
    `[b]${marker.join(",")},drawtext=fontfile=${FONT}:text='%{eif\\:n\\:d\\:4}':x=${x}:y=${y - 104}:fontsize=96:fontcolor=white:borderw=4:bordercolor=black,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,${BT709_FILTER}[picture]`,
  ].join(";");

  const file = path.join(out, "footage.mp4");
  await ffmpeg(
    [
      ...["-filter_complex", graph, "-map", "[picture]", "-frames:v", String(seconds * FPS)],
      ...["-c:v", "libx264", "-preset", "veryfast", "-crf", "18"],
      ...["-g", String(FPS), "-keyint_min", String(FPS), "-sc_threshold", "0"],
      ...[...BT709_TAGS, "-movflags", "+faststart", file],
    ],
    // The font is named without its folder: a Windows path would need escaping inside the filter.
    { cwd: FONT_FOLDER },
  );
  return file;
}

if (isMain(import.meta.url)) await makeFootage(readOptions());

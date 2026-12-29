// How the preview plays, decided in one place: `playback.json`. The app's window reads the same
// file when it starts, because software decoding is a switch of its browser.
//
// `liveGraphics`: graphics play as live pages until they are rendered. When this is false, only
// rendered graphics play, and a still of the graphic stands in until then.
//
// `softwareDecoding`: the browser decodes video without the graphics chip.
import playback from "./playback.json" with { type: "json" };

export const LIVE_GRAPHICS: boolean = playback.liveGraphics;

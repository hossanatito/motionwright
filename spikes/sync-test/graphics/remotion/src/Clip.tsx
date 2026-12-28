// A Remotion clip: a card in the bottom right, transparent elsewhere.

import { useEffect, useState } from "react";
import {
  AbsoluteFill,
  Sequence,
  cancelRender,
  continueRender,
  delayRender,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";

import inter700 from "@fontsource/inter/files/inter-latin-700-normal.woff2";
import inter900 from "@fontsource/inter/files/inter-latin-900-normal.woff2";

import { MARKERS } from "../../shared/layout.js";
import { MARKER_SQUARE, markerSquares } from "../../shared/marker.js";

const FONT = "Sync Inter";

export const fontsLoaded = Promise.all(
  [
    [inter700, "700"],
    [inter900, "900"],
  ].map(async ([url, weight]) => {
    document.fonts.add(await new FontFace(FONT, `url(${url}) format("woff2")`, { weight }).load());
  }),
);

/** Holds a render back until the bundled fonts are in place. */
function useFonts() {
  const [handle] = useState(() => delayRender("Loading the bundled fonts"));
  useEffect(() => {
    fontsLoaded.then(() => continueRender(handle), cancelRender);
  }, [handle]);
}

const Marker = ({ frame }: { frame: number }) => (
  <div style={{ position: "absolute", left: MARKERS.remotion.x, top: MARKERS.remotion.y }}>
    {markerSquares(frame).map((white, index) => (
      <i
        key={index}
        style={{
          position: "absolute",
          left: index * MARKER_SQUARE,
          width: MARKER_SQUARE,
          height: MARKER_SQUARE,
          background: white ? "#fff" : "#000",
        }}
      />
    ))}
  </div>
);

const Badge = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  return (
    <div
      style={{
        position: "absolute",
        left: 1040,
        top: 440,
        padding: "14px 32px",
        borderRadius: 999,
        background: "rgba(38, 132, 255, 0.8)",
        fontSize: 48,
        fontWeight: 700,
        transform: `scale(${spring({ frame, fps, from: 0.6, to: 1 })})`,
      }}
    >
      1s to 3s
    </div>
  );
};

export const Clip = () => {
  useFonts();
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const seconds = frame / fps;
  const cardShift = 20 * Math.cos(Math.PI * seconds) - 20;
  const sweep = interpolate(frame % (2 * fps), [0, 2 * fps], [0, 100]);

  return (
    <AbsoluteFill style={{ fontFamily: FONT, color: "#fff" }}>
      <div
        style={{
          position: "absolute",
          left: 1040,
          top: 548,
          width: 784,
          height: 420,
          padding: "48px 56px",
          borderRadius: 40,
          boxSizing: "border-box",
          background: "rgba(44, 14, 40, 0.55)",
          boxShadow: "0 36px 90px rgba(0, 0, 0, 0.5)",
          transform: `translateX(${cardShift}px)`,
        }}
      >
        <div style={{ display: "flex", fontSize: 132, fontWeight: 900, letterSpacing: -4, lineHeight: 1.2 }}>
          {[..."Remotion"].map((letter, index) => (
            <span
              key={index}
              style={{ display: "block", transform: `translateY(${13 * Math.cos(2.5 * Math.PI * (seconds - index * 0.06)) - 13}px)` }}
            >
              {letter}
            </span>
          ))}
        </div>
        <div style={{ marginTop: 12, fontSize: 120, fontWeight: 700, lineHeight: 1.1, fontVariantNumeric: "tabular-nums", color: "#8ce99a" }}>
          {String(frame).padStart(4, "0")}
        </div>
        <div style={{ position: "absolute", left: 420, right: 56, bottom: 92, height: 24, borderRadius: 12, background: "rgba(255, 255, 255, 0.25)" }}>
          <div style={{ width: `${sweep}%`, height: "100%", borderRadius: 12, background: "#4cc9f0" }} />
        </div>
      </div>
      {/* On screen from second 1 to second 3 only, as in the HyperFrames clip. */}
      <Sequence from={fps} durationInFrames={2 * fps} layout="none">
        <Badge />
      </Sequence>
      <Marker frame={frame} />
    </AbsoluteFill>
  );
};

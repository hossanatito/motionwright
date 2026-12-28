// The Remotion follow page: the clip in Remotion's own player, with no controls,
// moved with seekTo.

import { Player, type PlayerRef } from "@remotion/player";
import { createRef, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { useCurrentFrame } from "remotion";

import { follow, reportFailure } from "../../shared/follow.js";
import { FPS, HEIGHT, WIDTH } from "../../shared/layout.js";
import { Clip, fontsLoaded } from "./Clip";

declare const PREVIEW_SECONDS: number;

const length = PREVIEW_SECONDS * FPS;
const player = createRef<PlayerRef>();

let drawnFrame = -1;
let onDrawn: (() => void) | null = null;

/** The clip, saying which frame React has put on the page. */
const ReportingClip = () => {
  const frame = useCurrentFrame();
  useLayoutEffect(() => {
    drawnFrame = frame;
    onDrawn?.();
  }, [frame]);
  return <Clip />;
};

function untilDrawn(frame: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      onDrawn = null;
      reject(new Error(`Remotion did not draw frame ${frame}; it shows ${drawnFrame}`));
    }, 2000);
    onDrawn = () => {
      if (drawnFrame !== frame) return;
      clearTimeout(timer);
      onDrawn = null;
      resolve();
    };
    onDrawn();
  });
}

async function start() {
  createRoot(document.getElementById("root")!).render(
    <Player
      ref={player}
      component={ReportingClip}
      durationInFrames={length}
      fps={FPS}
      compositionWidth={WIDTH}
      compositionHeight={HEIGHT}
      style={{ width: WIDTH, height: HEIGHT }}
      controls={false}
      numberOfSharedAudioTags={0}
      clickToPlay={false}
      doubleClickToFullscreen={false}
      spaceKeyToPlayOrPause={false}
      moveToBeginningWhenEnded={false}
      acknowledgeRemotionLicense
    />,
  );
  await untilDrawn(0);
  await fontsLoaded;
  follow({
    length,
    showFrame: (frame) => {
      player.current!.seekTo(frame);
      return untilDrawn(frame);
    },
  });
}

start().catch(reportFailure);

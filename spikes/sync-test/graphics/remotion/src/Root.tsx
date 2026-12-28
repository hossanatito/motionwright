import { Composition } from "remotion";

import { FPS, HEIGHT, WIDTH } from "../../shared/layout.js";
import { Clip } from "./Clip";

export type ClipProps = { seconds: number };

export const Root = () => (
  <Composition
    id="sync-test"
    component={Clip}
    width={WIDTH}
    height={HEIGHT}
    fps={FPS}
    durationInFrames={FPS}
    defaultProps={{ seconds: 1 } satisfies ClipProps}
    calculateMetadata={({ props }: { props: ClipProps }) => ({ durationInFrames: props.seconds * FPS })}
  />
);

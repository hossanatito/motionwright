export type * from "./types.js";

/** The version of this interface. An engine's manifest names the one it was written for. */
export const ENGINE_API_VERSION = 1;

/**
 * What `render` and `still` reject with when their signal is aborted. `stopped` says whether all
 * their programs have ended and nothing uses their files or `output` any more.
 */
export class RenderCancelled extends Error {
  // Checked by name, since a plugin may carry its own copy of this class.
  override name = "RenderCancelled";

  readonly stopped: boolean;

  constructor({ stopped = true }: { stopped?: boolean } = {}) {
    super("The render was cancelled");
    this.stopped = stopped;
  }
}

export type * from "./types.js";

/** The version of this interface. An engine's manifest names the one it was written for. */
export const ENGINE_API_VERSION = 1;

/** What `render` and `still` reject with when their signal is aborted. */
export class RenderCancelled extends Error {
  // Checked by name, since a plugin may carry its own copy of this class.
  override name = "RenderCancelled";

  constructor(message = "The render was cancelled") {
    super(message);
  }
}

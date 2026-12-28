# What Phase 0 leaves for Phase 1

Things learned or put off while building the foundation. The Phase 1 plan must place each one in a task, or say why not.

## Must be done

- **Children end with the app.** Closing MotionWright normally ends its helper. A crash does not end what the helper started. Put the helper in a Windows job object, and a process group elsewhere, before it starts Chrome or FFmpeg.
- **Time to clean up.** A cancelled or closing helper now gives jobs 6 seconds to stop. Hold each engine to that with real jobs; one that takes longer is left behind.
- **Waiting for a cancel.** Dropping a request in Rust cancels it but throws away the helper's answer. Export needs a way to cancel and then wait for that answer before it uses the same `output` again.
- **No commands for graphics.** Test in WebView2 that a graphic's page cannot call a command. wry adds its start-up scripts, with Tauri's invoke key, to subframes too, and Tauri treats `http://<registered-scheme>.localhost` as local, so give graphics an address that is not of that form.
- **Progress.** Rust drops `job/progress` today, and export needs it.
- **Engine calls.** Agree the helper's method names and shapes before the plugin work and the export work split. `EngineContext` also needs to name the folder of fonts shipped with the app.
- **Third-party notices** for the Rust crates, React and the other packages, generated and checked in `windows-app.yml`, before the installer is shared with anyone else.
- **One project, two copies of the app.** Decide what happens when both open it.
- **A hung helper.** A request has no time limit, because renders are long. The app needs another way to notice a helper that has stopped answering, and the window needs a limit on waiting for a command.
- **No network for graphics.** A page's own policy still lets out preconnects, WebRTC and moving to another address. The window needs its own block below the page, like the switches listed in the [engine interface](../agreements/engine-interface.md), tested in WebView2 on Windows. The switches have only been tried in Chrome.
- **Fonts and modules in previews.** Preview pages run on an opaque address, so the files must be served with `Access-Control-Allow-Origin: *`.
- **HyperFrames' dependencies.** `npm audit` listed 11 high findings in the sync test's folder. Work out which can be reached from the plugin.

## Worth knowing

- **HyperFrames preview:** seek with `window.__player.renderSeek(seconds)`. `window.__hf.seek` works only inside its renderer.
- **HyperFrames on Windows** logged "Timed out closing browser; forcing browser process shutdown" and two missing resources during a good render. A cancel must end Chrome at once and not ask it to close.
- **Puppeteer on Windows** ends Chrome with `taskkill`. Check that this does not flash a console window in the app, and note that it has no time limit.
- **Remotion** (Phase 5) renders only with its own FFmpeg. Never give it a `licenseKey`, because it then reports renders to its makers.
- **Several videos at once:** Chrome halves the window's refresh rate when two or more videos of the same frame rate are showing. A 2-pixel video of another rate prevents it.
- **A video's frame is announced before it can be seen.** Count it from its `expectedDisplayTime`.
- **A video that has fallen behind** must seek to where the clock will be when the seek ends, or it never catches up.
- **Steer a playing video by the frames shown**, from `requestVideoFrameCallback`, and not by `currentTime`. While `currentTime` stayed within 0.1 frame of the clock, the frame Chrome showed sat up to 0.8 behind or 0.7 ahead of it for many seconds. What is shown moves by a whole frame at a time, so correct only from about three quarters of a frame: correcting at half changed the speed up to 25 times in 4 seconds and skipped frames. Several videos must also be steered towards each other: when two differ by three quarters of a frame, the one further from the clock gives way. Steered to the clock alone, they can sit on opposite sides of it, two frames apart. In a simulation of three videos that happened in at worst 40% of the refreshes at 50 and 75 Hz, 25% at 120, 42% at 144, 36% at 165, 0.3% at 59.94 and none at exactly 60. Steered towards each other, it was none at every rate after the first 5 seconds.
- **Transparent VP9** needs FFmpeg's `libvpx-vp9` decoder; its own decoder drops the transparency. Newer FFmpeg versions also need every colour mark set by hand.
- **Keeping Chrome warm** between stills would need a `close` in the engine interface. Today each still starts Chrome.
- **Checks on GitHub's Windows machines** run as an administrator, where WebView2 ignores its environment variables. `windows-app.yml` opens the debugging port with a machine policy instead.

## Small things put off

- `mw-runtime`: a crash dump that takes over a second loses the helper's exit code; a start that never returns holds a thread at exit.
- `mw-runtime`: a helper whose output closes early is killed after 1 second, also while `stop` is giving it 7.
- Engine tests do not check straight alpha, BT.709 or the absence of a sound track, and the plain test engine does not mark its video as BT.709.
- Engine tests: a parent id that Windows has used again can show a false leftover program.
- Chat edits need an edit of their own in Phase 2, because `setGraphicValue` marks a value as edited by hand.

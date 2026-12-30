# What works on the Mac

MotionWright is for Windows first, and a Mac build comes in Phase 7. Until then the checks also run on GitHub's Mac (macOS 15 on Apple's processors), and a failure there stops nothing. This is what they showed on 29 and 30 December 2026.

It is read from the logs of 21 runs. The last one is of commit `7407656`. The logs of the two runs after it, `47a356a` and `f824df5`, could not be fetched, and later changes to the preview and to the drawing have not been seen on the Mac at all.

## Not tried

- **The app itself.** It has never been built, installed or started on a Mac. There is no workflow for it.
- **Pictures of the screens** have not been compared with those from Windows, so nothing is known about differences in how they look. The tests of the screens run in Chrome, and the app's window on a Mac is Safari's engine.

## What worked in every run

- Lint, types, and the unit tests of the screens and the timeline.
- The tests of the screens in a browser: all 48, later 49, in each of the 13 runs that show their result. They take 2 to 3 minutes.
- All Rust code compiles, without a warning.
- The Rust tests, but for six that failed in one run each. One was a test's own fault, four needed another FFmpeg, and the last is in the table below. That includes importing, the project's file and the export.

Homebrew's plain `ffmpeg` has neither WebP nor `zscale`, so HDR footage and some pictures fail with it. `ffmpeg-full` has both.

## What failed

The first two runs were green. None has been since.

**Failed every time, and is cured.** In the first 7 runs with the preview, the same 8 or so of its tests failed each time: everything that has to move with the clock, and footage that stands still for a moment. From the next run on they passed. Only the one for 1.5 seconds failed once more.

**Comes and goes.** This is from the last 7 of the 21 runs:

| What | Runs | |
| --- | --- | --- |
| A graphic whose render cannot be shown: the words that say so do not come in time | 5 | Not in the last run |
| Footage that never starts again gets a new video: that does not come in time | 4 | Not in the last run |
| A graphic that never ends drawing is stopped, and the others go on | 3 | Not since each graphic has a process of its own |
| A video that takes the place of another is seen too early | 3 | Was a real fault, seen on Linux too, and cured. A test beside it failed in the last run |
| A graphic at the host of one that hung | 2 | The last two runs. Failed on Windows too, and changed since |
| Footage that nothing can get going is named | 2 | |
| A render of a graphic with a faulty script or style sheet stops for another reason than expected, a different test each time | 4 | Once the computer was too busy, once the drawing part ended, twice not known |
| Chrome's drawing part ended in an ordinary render | 3 | See below |
| Chrome did not start at all, "Failed to launch the browser process" | 2 | Once more before these runs |

In three runs before these, a picture at double size differed from the one at single size at frame 12. That has not come again, and its cause is not known.

The safety tests, in which a graphic tries every way out, failed in the first three runs with the preview. Where the log says why, one way had not been tried, or did not work even without protection. No run shows a graphic that got out.

Many of these are waits that ran out. GitHub's Mac is slow: the engine's tests take about 15 minutes there. So a good part may be the computer and not macOS, but that is not proved.

## Chrome's drawing part ends

Chrome draws in a program of its own. On the Mac that ended by itself in ordinary renders: once in the run of `44beb85`, twice in that of `dc42532`, and twice in that of `7407656`. Where the log gives a frame, it was between 2 and 6. MotionWright notices it, stops the render, says that the graphic is probably all right, and asks for another try. No wrong video comes out.

- In the last of these runs the log once names two different programs before and after, so that end was real. The logs of the earlier ones do not say.
- It has not been seen on Windows or Linux. Windows reported it 21 times in the run of `47a356a`, but that was a fault in how MotionWright looked, and is cured.
- Why it ends is not known. On a user's Mac it would mean an export that has to be started again, so it has to be understood before Phase 7 is finished.

## Known differences to build for

- `tools.json` names Chrome and FFmpeg for Windows only.
- Rendered graphics reach the preview as transparent WebM, which Safari's engine is not known to show with its transparency. It may need another format.
- The user's media have other addresses: `mwmedia://localhost` and not `http://mwmedia.localhost`.
- The switches that keep a graphic off the network are Chrome's. The window on a Mac needs something else, tested as on Windows.
- After a crash of the app only the helper is sure to end. Chrome or FFmpeg can go on.
- Quitting with Cmd+Q may not ask the window first, as closing it does, and then the last words typed could be lost. Not tried.

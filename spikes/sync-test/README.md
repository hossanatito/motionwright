# Sync test

A throwaway test. It is not part of MotionWright and will be deleted once it has given its answer.

It answers one question: can a HyperFrames graphic, a Remotion graphic, footage and sound stay within one frame of each other for 60 seconds in a Tauri window on Windows? It plays them twice, first with the graphics as live pages and then with their rendered versions, and compares what is on screen with an exported video.

Every layer draws its own frame number as a strip of black and white squares, so a picture of the window shows which frame each layer was really on.

## Making the material

Needs Node 22.24, FFmpeg and Chrome. It uses the ones on the system, or those named in `MW_FFMPEG_PATH`, `MW_FFPROBE_PATH` and `MW_CHROME_PATH`.

```
npm ci
npm test
node tools/build-material.mjs --seconds 60 --out app/public/material
node tools/check-material.mjs app/public/material --seconds 60
```

Set `PUPPETEER_SKIP_DOWNLOAD=1` before `npm ci` to stop a package fetching a second Chrome. Use `--seconds 4` while working on it. The large ProRes masters stay in `.work/`; nothing generated is committed.

## The app

`app/` is the test itself, a page; `src-tauri/` is the Windows program around it. The page plays both versions, measures on every screen refresh, photographs the window, and writes a report with a verdict. The rules for a pass are in `app/src/report.ts`, and what makes a run worthless is in `app/src/measure.ts`.

```
npm run typecheck && npm run test:page
node app/e2e/run.mjs --material <folder with 8-second material>              # checks the test in Chrome, and that it can fail
node app/e2e/run.mjs --material app/public/material --once report.json       # one full run in Chrome
npx tauri build --bundles nsis                                               # the installer, on Windows, with the material in place
"MotionWright Sync Test.exe" --auto report.json                              # runs without a click
```

"Find the cause" is a second button, for a PC on which the footage freezes. It plays the same minute in three ways, five times each: as in the test, with the footage decoded in software, and with rendered graphics. Nothing corrects the footage after its first stop. The runs in software happen in a second window with a browser of its own, because a browser takes `--disable-accelerated-video-decode` only when it starts. The browser itself says which decoder it used, and without proof of software decoding nothing is compared. By itself, and shorter: `--auto report.json --find-cause --rounds 1 --seconds 6`.

The test hears its own clicks on their way to the sound output, not from the speakers, so it asks the person about those.

## Showing the preview pages

`preview/hyperframes/index.html` and `preview/remotion/index.html` are 1920×1080 pages with a clear background. Put each in a frame with `sandbox="allow-scripts"` and serve it with the policy in `PREVIEW_POLICY` in `tools/check-preview.mjs`, which is what the check uses. A page sends `{ mw: 1, type: "ready", length }`, then answers each `{ mw: 1, type: "show", frame }` with `{ mw: 1, type: "shown", frame }`, or with `{ mw: 1, type: "problem", message }`. HyperFrames' runtime also sends the host messages of its own, without `mw`; ignore them.

## Licences

This folder is Apache 2.0. Remotion has its own licence, and is installed only here and only for this test. The installer carries the licences of what the page and the graphics are made with; `app/installer-files.mjs` gathers them.

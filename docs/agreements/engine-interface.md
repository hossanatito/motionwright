# The engine interface

An engine turns a graphic's source into pictures. HyperFrames is the first; Remotion and community engines connect the same way. This document says what an engine must do. The types are in `packages/engine-api/src/types.ts`, and the tests in `packages/engine-api/src/conformance.ts` hold an engine to it.

The interface version is 1 (`ENGINE_API_VERSION`). An engine's manifest names the version it was written for.

## Words used here

- **Frame.** Time is counted in whole frames, starting at 0. A graphic of length 90 has frames 0 to 89. A frame rate is a fraction: 30 is `{ "num": 30, "den": 1 }`.
- **The graphic's folder.** The folder in `graphics/` that holds one graphic. The app owns `graphic.json` in it. Everything else in it belongs to the graphic; the engine writes only in `src/`.
- **The context.** Every call that does work receives the app's own Chrome, FFmpeg and ffprobe, the folder of the fonts shipped with the app (`fontsDir`), a folder to work in (`workDir`), and two ways to log, `log` and `logGraphic`.

## What an engine provides

An engine is an object with a manifest and six abilities.

| | Receives | Gives back |
| --- | --- | --- |
| `manifest` | | `id`, `name`, `version`, `engineVersion`, `apiVersion: 1`, `license`, `templates`. The id is written like a setting's id and never changes. Project files store it with `version`, the plugin's own; `engineVersion` is that of the engine inside |
| `create` | The graphic's folder, a length, a frame rate, perhaps the name of a template | Nothing. The new source is in `src/` |
| `describe` | The graphic's folder and a frame rate | The length, the editable settings, and any problems in the source |
| `preparePreview` | A target | A folder to serve and the page in it to open |
| `render` | A target, a range of frames, a format, where to write | How many frames it wrote |
| `still` | A target, one frame, where to write | Nothing. A transparent PNG is at `output` |
| `guide` | | Markdown that teaches the AI to write graphics for this engine |

A **target** is what to draw: the graphic's folder, the project's folder, the setting values, the size, the frame rate, and perhaps a scale.

The app calls all of this through its helper. [Helper methods](helper-methods.md) says how.

### Rules for every ability

- Only `create` writes to the graphic's folder, and only to `src/`. Everything else goes in `workDir` or at `output`.
- The app owns `workDir`. An engine deletes its own temporary files there when a call ends, and leaves prepared previews alone.
- Chrome is always the app's. An engine may use other programs that it ships itself, as Remotion does its own FFmpeg, but it never downloads one.
- Any path may contain spaces and non-English letters.
- Calls may overlap, for the same graphic or for different ones.
- When a call ends, whether it finished, failed or was cancelled, it leaves no program running. An engine that keeps a pool of browsers must turn it off or empty it.

### What may be logged

The app keeps a small log file, which must hold no text from a user's project. So the context has two functions:

- `ctx.log(text)` is for the engine's own words: what failed, which program, exit codes, times, file names.
- `ctx.logGraphic(text)` is for everything else: what a page writes to its console, script errors with their messages, setting values, and the output of Chrome, FFmpeg or the engine inside, which can quote paths and titles. Beside a tool's output goes one `ctx.log` of the engine's own that says what happened, with the exit code.

Whatever an engine rejects with is shown to the user, so its message is a plain sentence, also when the disk is full. Paths and a tool's own words go to the log.

The same goes for what a graphic says: a script's error, what its page answers, and names that it chose itself. The user reads "One of this graphic's scripts has an error (src/title.js, line 3)." The place is left out unless that file is in the graphic's folder and has a plain name, without spaces, as a name can be a sentence too. What the script said is in the problems of `describe`, for whoever mends the graphic, and in `ctx.logGraphic`. The app shows neither.

### Templates

`templates` in the manifest lists what people can start a graphic from, in the order they are shown. Each has the `id` that `create` takes, a `name` for people, and its length in `seconds`; the app turns that into frames and gives it to `create`. A template that is only for tests is not listed.

### Describing

A broken source is not a crash. `describe` reports it as a problem with severity `error` and a message a person can act on, with the file and line if known. A length is at least 1, as `graphic.json` requires. If the source is too broken to give one, the description has no length, and has an error that says why.

### A slow computer

An engine gives up on a graphic whose script never ends, or the work would never end either. But a computer can be slow for reasons of its own: a disk that is busy with an update or a virus scan can hold up every program for 40 seconds. A good graphic must not be refused for that. So an engine keeps two times apart:

| | Counts while | Limit |
| --- | --- | --- |
| The graphic's time | its own scripts could be what takes so long | 15 seconds for each thing: loading, getting ready, one frame |
| The computer's time | the program that draws starts, the page or a file that it asked for has not come, or a picture is being taken | 90 seconds for all of the loading, and again for each frame |

- When the graphic's time is up, the graphic has a fault, and the message says so. `describe` lists it as a problem.
- When the computer's time is up, the call rejects, `describe` too. The message says that the computer was too busy, that the graphic itself is probably all right, and that it is worth trying again. It is never among a graphic's problems, as those are faults of the graphic.
- A graphic must not win time by asking for one file after another. A file that comes at once is not waited for.
- A page takes no files while one of its scripts runs, so a missing file does not always mean a slow computer. If the page does not answer and its program uses the processor, a script is running. If it uses none, or if the browser itself does not answer either, it waits for the computer.
- All the frames of one render share 5 minutes for what the computer takes over 15 seconds in a frame. A long render of large pictures is slow in every frame, and good, so what is under 15 seconds does not count.
- A cancel is answered as quickly as ever, whatever is being waited for.
- The limits that other libraries bring count too. Puppeteer gives up on starting Chrome, on a new page and on opening an address after 30 seconds each, unless it is told otherwise.

`packages/engine-hyperframes/src/patience.ts` does this.

### When the drawing part ends

What draws the pictures can end on the way while the rest works on. Chrome draws in a program of its own, its GPU process. When that ends, Chrome starts another and says nothing, but what was on a canvas is lost, and the next frames are empty until the page draws it again.

- `render` and `still` never finish with a picture that may be wrong. If the engine's drawing part has ended since the graphic began to load, they reject and leave nothing at `output`. It does not matter whether the graphic uses a canvas: stopping without need is allowed, missing an end is not.
- The message is a plain sentence. It says that the drawing part stopped, that the graphic itself is probably all right, and that it is worth trying again.
- The graphic is not blamed, also when one of its scripts failed because of it.
- The engine asks the browser and not the page, as a page need not know and can say anything. It asks after each picture, before it uses it. `ctx.log` says at which frame the end was noticed.
- This does not concern the preview, which is drawn again all the time.

**An engine that cannot tell has to say so here:**

| Engine | Can it tell? |
| --- | --- |
| HyperFrames | Yes: `packages/engine-hyperframes/src/painter.ts` |
| The example in `packages/engine-api/test/plain-engine` | No, it does not look. It is for tests only |

### Settings and values

A setting has the same JSON shape here as in `graphic.json`, and `project-format.md` gives the rules for it. The app refuses a graphic that breaks them, so the engine tests check them:

- An `id` is 1 to 64 letters, digits, `.`, `-` or `_`, and does not start with a dot. No two settings share one.
- Numbers are finite, `min` is not above `max`, and `step` is above zero.
- A choice has at least one option, and no option twice.
- A default fits its own setting: within `maxLength` or `min` to `max`, one of the options, a colour as `#RRGGBB` or `#RRGGBBAA`, a path that stays inside its folder.

`values` holds values by setting id. A setting that is missing from it uses its default. The app checks values against their settings before the engine sees them.

The value of an `image` setting is a path with forward slashes:

| Value | Meaning |
| --- | --- |
| `media/logo.png` | A file in the project's media folder: `projectFolder` + `media/logo.png` |
| `src/mark.png`, or any other path | A file in the graphic's own folder: `folder` + the path |
| `""` | No picture. A default of `null` means the same |

### Rendering

- **Scale.** A render or a still has `size` times `scale` pixels. The scale is 1 or 2, and 1 if it is left out. The layout is that of `size` at both: text breaks in the same places, and something 10 pixels wide in a picture of 1920×1080 is 20 wide at scale 2. Shrunk to half, the picture at scale 2 looks like the one at scale 1. Drawing at twice the device scale does this; making the page twice as big does not. `preparePreview` disregards the scale.
- `from` is included and `to` is not: 5 to 15 is ten frames.
- The app asks `render` and `still` only for frames inside the graphic, 0 to its length less 1. Where a clip is longer, the app repeats the last frame itself.
- The background is transparent, in renders and in stills.
- Alpha is straight, not premultiplied. Video colour is BT.709. A render has no sound track.
- A video file has the frame rate that was asked for, exactly: 30000/1001 is not 30.
- The folder that holds `output` exists. A file already at `output` is replaced.

| Format | `output` is |
| --- | --- |
| `prores4444` | A `.mov` file, ProRes 4444 with transparency |
| `webm-alpha` | A `.webm` file, VP9 or VP8 with transparency |
| `png-sequence` | A folder the engine makes, holding one PNG for each frame and nothing else. Sorting the names gives the frame order |

- `progress(done, total)` counts frames. `total` is the number asked for, `done` never goes down, and the last report is `total` of `total`.
- When `signal` is aborted, `render` and `still` reject with an error whose `name` is `RenderCancelled`, within 5 seconds, and leave nothing at `output`. This holds until the moment they end, so also while the last frame is being stored. If the signal is already aborted, they do not begin. Trouble with cleaning up, such as a file Windows still holds, is logged and does not replace that error. `RenderCancelled` is exported from `@motionwright/engine-api`. It is recognised by name because a plugin may carry its own copy of the class.
- **`RenderCancelled` has a `stopped`, which is true or false.** True is a promise: every program the call started has ended, and nothing uses its files or `output` any more. False means that the 5 seconds were up first, so a program may still be running or something may be left at `output`. The app reuses and deletes files on the strength of it, so an engine that does not know says false. The helper passes it on as two different answers: see [Helper methods](helper-methods.md).

A person who presses Cancel should see it work at once. 5 seconds is the limit for a slow machine, not the aim. What makes an engine slow to answer, and what to do about it:

- **Chrome is asked to close.** On Windows it can agree and then stay. Puppeteer's `browser.close()` waits 5 seconds before it ends Chrome. Do not ask: end Chrome and every program it started at once, then wait until it is gone, for 2 seconds at most. Its profile is temporary, so nothing is lost. With Puppeteer, aborting the `signal` given to `launch` does this.
- **The cancel is noticed only between steps.** Starting Chrome alone can take 15 seconds on a slow machine. Ending Chrome from the signal itself covers every step.
- **A step does not notice that Chrome is gone.** If Chrome ends while Puppeteer is opening a page, Puppeteer can wait 30 seconds before it says so. Stop waiting for the step when Chrome's program ends.
- **FFmpeg is asked to stop.** It does not heed a polite request while it waits for its next picture. End it with `SIGKILL`.
- **A busy file is retried for long.** Windows can hold a file for a moment after its program has ended. Try again for a second or two, then log it. Node's own `maxRetries: 10` with `retryDelay: 100` can take over 5 seconds.
- **The waits add up.** Limits of 2 seconds each for Chrome, FFmpeg and files can pass 5 seconds together. Start one clock at the cancel and let it end every wait, the one for Chrome to start included.
- **A dropped step finishes later.** A picture still being written when the engine gives up on it can appear at `output` after `output` was deleted. Do not begin a write after a cancel. If one is under way, wait for it, then delete.

`packages/engine-api/test/plain-engine/engine.ts` is an example. From the cancel, it gives programs and unfinished work 2 seconds and its files 3 seconds, then answers whatever happens. What has not stopped or been deleted by then is logged and left, and `stopped` is false. So a program that cannot be ended, or a disk that takes over 2 seconds to write a picture, can still leave something behind, but the app is told. When nobody has cancelled there is no such hurry: wait for up to a minute, as the disk may be busy, and try again at a later call to delete a temporary folder that had to be left.

## The preview page

The page follows; it never leads. It does not play by itself. The editor's clock says "show frame 10" and the page answers "frame 10 is showing". This is what keeps several engines, footage and sound together.

`preparePreview` returns `{ root, entry }`. The app serves the folder `root` at an address of that preview's own and opens `entry`, a path inside it with forward slashes. Everything the page needs must be in `root`, including fonts, scripts and the pictures its settings name. The values are fixed when the page is made.

**When something changes,** the app prepares the preview again, gives the frame its new address, and the new page says `ready` in its turn. `connectPreview` then sends it the last frame that was asked for, so it goes back to where the old page was. A last `shown` from the old page can still arrive after the editor has asked for the new one, so the editor disregards `shown` from then until the next `ready`.

**A preview's `root` lasts until the app deletes it.** The app does that when the preview has been replaced or closed. Each call gives a new folder inside `workDir`. An engine never deletes or reuses an earlier one, because a page may still be loading from it.

### Messages

| From | Message | Meaning |
| --- | --- | --- |
| Editor | `{ "mw": 1, "type": "show", "frame": 10 }` | Show this frame |
| Page | `{ "mw": 1, "type": "ready", "length": 90 }` | Any frame can now be drawn |
| Page | `{ "mw": 1, "type": "shown", "frame": 10 }` | This frame has been drawn |
| Page | `{ "mw": 1, "type": "problem", "message": "…" }` | Something went wrong |

- `ready` is sent once by each page, after fonts and pictures have loaded.
- `shown` is sent once the frame is on the page as the browser paints it. After the drawing settles, the page waits for one `requestAnimationFrame`, posts itself a task from inside it, and sends `shown` from that task. The animation frame's callback runs before layout and paint; the task runs after them. Waiting for a second animation frame would be too slow.
- If several `show` messages arrive while a frame is being drawn, only the newest is drawn next. The others get no answer.
- A frame past the end shows the last frame, and `shown` names the frame that was drawn. Asking a 90-frame graphic for frame 200 is answered with `shown` 89.
- If drawing a frame fails, the page sends `problem` in place of `shown`, and later frames still work.
- **The words of a graphic are never shown as the app's.** A graphic can come from anybody, and its scripts can send any `problem` they like. The editor shows the `message` only if it is, to the letter, one of the sentences in `PAGE_PROBLEMS` of `@motionwright/engine-api/problems`; `ownSentence` decides it. Everything else is shown as "This graphic has a problem." So an engine has its page send one of those sentences, without names, numbers or what a script said. A new sentence is added to that list.
- A page may send `problem` right after `ready`: a script failed as the page loaded, but frames can be drawn. A render of that graphic fails, so the editor goes on showing the problem until the next `ready`.
- A frame looks the same whichever frame was shown before it.
- Each side ignores messages it cannot read. The page listens only to its parent window, and the editor only to the window of its own preview frame. The editor must check the window and not the origin: every isolated page has the origin `"null"`.
- The newest frame asked for wins, on both sides, also when it is asked for before the page is ready.
- **The editor sets a time limit** for `ready` and for `shown`, and says that the preview does not work when it passes. A page can fail without a word: a script that does not load cannot report it, nor can a page that does not load itself. Chrome also stops animation frames in a hidden preview, so the limit counts only while the preview can be seen. It has to be longer than the 90 seconds a page may wait for a slow computer, as the page then says so itself.
- **A page looks after the engine's own files.** Chrome's headless shell drops a request, also one to this computer, if the computer's network changes while it connects, and other things can fail once, too. So a page of HyperFrames loads itself again up to four times, within two seconds, if one of the plugin's scripts or style sheets does not come. It says nothing until then, so it does not send `ready` just before it goes. If a script never comes, it sends `problem`. If a style sheet never comes, it draws without it, and sends `problem` right after `ready`. The count is in the address, after `#`. If the graphic changes that, the page gives up sooner.
- **Nothing in a preview may listen for `beforeunload`.** An engine sees to that before any other script runs, also for the graphic's own scripts and its libraries. To end a page that hangs, the editor puts an empty page into its frame. A browser first asks a page that listens for `beforeunload`, and one that hangs does not answer. It then waits, and the page keeps a whole core of the processor busy. In the app's window on Windows such a page had ended within a few seconds, and in Chrome 159 on Linux within one. While DevTools or a test look into the browser, or if it was started with `--disable-hang-monitor`, it can take much longer than ten seconds.
- **A frame that waits to be shown is see-through, and never `visibility: hidden`.** The previews come from another site than the window, and Chrome draws no such frame while it is hidden. It would wait for its first `shown` for ever.
- **Each live preview has a process of its own**, because each is a site of its own: see below. One that never ends drawing stops no other. The editor takes its frame away when the time limit has passed. It loads the page once more when that process has ended, because the computer can hold up a good graphic, too. If the second one is too late as well, that address is not loaded again. This costs memory, about 40 MB each for the graphics that come with the app, so at most six previews are live at once, those under the playhead first. A graphic beyond that waits for its render.

### The two files that speak them

An engine does not write these messages itself. In the page:

```js
import { followHost, reportProblem } from "@motionwright/engine-api/follow-page";

try {
  await document.fonts.ready;
  followHost({
    length: 90,
    showFrame(frame) {
      // Draw it. Return a promise if drawing takes time.
    },
  });
} catch (error) {
  reportProblem(error);
}
```

`followHost` reports a `showFrame` that fails. `reportProblem` is for whatever goes wrong before that. Both send the message of the error, so throw one of `PAGE_PROBLEMS` where it says more than "This graphic has a problem."

In the editor, connect before setting the frame's address:

```js
import { connectPreview } from "@motionwright/engine-api/follow-host";

const preview = connectPreview(frame, { onReady, onShown, onProblem });
frame.src = address;
preview.show(10); // kept, and sent whenever a page says it is ready
preview.close();
```

Neither file depends on anything. They are TypeScript, written so that removing the types leaves plain browser JavaScript: bundle them, or strip their types with Node's `stripTypeScriptTypes`.

## The sandbox

Graphics are untrusted. The preview frame has `sandbox="allow-scripts"`, and never `allow-same-origin` together with it, so the page has no address of its own, no storage, and no way to reach the app. Once a graphic is leaving, its frame has only `allow-same-origin`, and nothing that comes into it can run a script. The app serves it like this:

- Each prepared preview has a host of its own, `http://<name>.localhost:<port>/<key>/`, which serves its `root` and nothing else. The name and the key are random and cannot be guessed. The app makes 256 names when it starts, and a name comes back only after all others that were free, with another key. That is long after its last preview, whose process can go on for a few seconds. The server compares the whole `Host` header with it, and refuses every other one, also `127.0.0.1`, `localhost`, or the app's own names `tauri.localhost`, `ipc.localhost` and `mwmedia.localhost`. In the policy below, `'self'` is that one preview.
- Every file is sent with `Access-Control-Allow-Origin: *`. Without it an isolated page cannot load its own fonts or script modules.
- Every page is sent with this policy:

```
default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; object-src 'none'; base-uri 'self'; form-action 'none'
```

- The editor's own policy lists only the previews' addresses in `frame-src`, so a page cannot send its frame elsewhere.

**The policy alone does not cut a page off from the network.** Tried in Chrome 159: a `preconnect` link, a WebRTC connection, and a page that tries to leave for another address each reach a server of the page's choosing, although nothing is loaded from it. The app must also block the network below the page. The tests' Chrome does it with these switches, and all are needed:

| Switch | Stops |
| --- | --- |
| `--proxy-server=http://127.0.0.1:9` | Connections, by sending them to a proxy that does not exist. `127.0.0.1` itself still works |
| `--webrtc-ip-handling-policy=disable_non_proxied_udp` | WebRTC's UDP packets, which go around a proxy, in full Chrome |
| `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` | The same in the headless shell, which is the Chrome that users get |
| `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1` | Name lookups. WebRTC looks up the name of a TURN server reached over TCP even with the other two, and a graphic could put data in that name |
| `--disable-features=WebRtcHideLocalIpsWithMdns` | What is left of a lookup when the name ends in `.local`: the rule above turns the name into `~NOTFOUND`, and WebRTC then asks every computer nearby for that. Without this feature WebRTC would give a page this computer's own address, but the two switches above leave nothing to give |

Of two `--disable-features` Chrome heeds only the last, so all features have to stand in one. Puppeteer puts its own and ours together. For the app they are in one list in `browser-args.json`.

**Chrome says nothing of a switch that it does not know.** Of the two for WebRTC, Chrome 159 knows only the first and its headless shell only the second, so neither is a copy of the other. A switch that protects needs a test that sees it work, in the very Chrome that is used. Chrome's network log is no such witness: it says nothing of a lookup for WebRTC that Chrome leaves to the system. `lookupsBy` in `packages/engine-api/src/test-tools.ts` reads Chrome's own count instead.

A test in `packages/engine-api/test/follow.test.ts` counts the UDP packets and name lookups that WebRTC gets out of Chrome with and without them. `packages/engine-hyperframes/test/network.test.ts` does it for the plugin's own Chrome, with every way out that we know of, and shows for each switch what gets out without it. WebView2's version changes on its own, so `window.ts`, described below, makes the same test in the app's window.

The app's window is started with these and with `--proxy-bypass-list=<-loopback>;*.localhost:<port>`, where the port is that of the preview server. Without it Chrome goes straight to every address of this computer, so a graphic could reach any server on it. For the previews' own names `--host-resolver-rules` there begins with `MAP *.localhost:<port> 127.0.0.1:<port>`. It holds for this one port: the same names at another port, and every other name, are not found, and nothing is looked up. Both keep `*`, since the browser of the last run has to be given the same arguments, and the server refuses every name that is not a preview's.

On Windows the app itself answers inside the browser for its own pages, its commands and the user's media: for every address that begins with `http://tauri.`, `http://ipc.` or `http://mwmedia.`, whatever its port. No switch sees such a request, and neither does the preview server. Two things keep a graphic's frame from going there, and each is enough by itself at any name but the plain ones:

- The editor's `frame-src` names each of the 256 hosts. A `*` there would also stand for `tauri.localhost:<port>`.
- The app gives its pages and the user's media only under the plain names `tauri.localhost` and `mwmedia.localhost`, without a port, and refuses all others with 403. The commands take no `GET`, so a frame gets nothing from them.

One thing is turned off for the previews: Chrome's own check `LocalNetworkAccessChecks` keeps a page at `http://tauri.localhost`, where the app's window is on Windows, from showing anything that this computer serves. These switches do what it did for us, and more: with it off, still nothing gets out. All of this is in `apps/desktop/src-tauri/browser-args.json`.

`packages/preview-clock/safety` lets a graphic loose that tries every way out we know, and tries to read what is not its own. `safety.test.ts` does it in Chrome, once with and once without protection. `window.ts` does it in the window of a built app on Windows, and says how to start it. On Linux it does the same with the app's real commands, and Chrome for its window. Both also read the browser's network log, where a name that was looked up would be. A new way out belongs in `hostile.html`.

One thing is left open: a page can send UDP packets to the port of the preview server at `127.0.0.1` with `new WebTransport("https://<its own host>:<port>/")`, since its policy allows its own host. They reach nothing outside this computer. The server does not listen for them, though another program could at that number.

Renders run with the same limits.

## Testing an engine

Add a test file to the engine's package and run it with Vitest:

```ts
import { defineEngineTests, testContext } from "@motionwright/engine-api/conformance";
import { myEngine } from "../src/index.js";

defineEngineTests("my engine", async () => ({
  engine: myEngine,
  ctx: testContext(),
  template: "engine-test", // may be left out
}));
```

The suite waits up to 90 seconds for a preview, and gives each test 2 minutes, so that a computer that stands still for a while does not fail an engine. Only the 5 seconds after a cancel are held to exactly.

`testContext()` finds Chrome, FFmpeg and ffprobe in the usual places. Its `fontsDir` is an empty folder; an engine whose graphics need the app's fonts puts their folder in its place. To choose others, set `MW_CHROME_PATH`, `MW_FFMPEG_PATH` and `MW_FFPROBE_PATH`. If one is missing the suite fails and names it; it never skips. Name the real programs, not launchers for them: some Windows installers put a small `ffmpeg.exe` on PATH that starts the real one, and stopping it leaves the real one running. FFmpeg needs the `libvpx-vp9`, `prores_ks` and `png` encoders, which the common builds have.

The suite works on a graphic made from `template`, so an engine can have a template just for this. If it is left out, the suite uses what `create` makes when no template is named. With its default settings, that graphic must:

- leave part of the picture empty,
- look different on every frame from 5 to 20,
- have a text setting and an image setting that both show on frame 10,
- draw something on frame 10 whose size is given in pixels, so that a page that is made bigger in place of being scaled is noticed.

`packages/engine-api/test/plain-engine` is the smallest engine that passes, and a good place to start reading. It is for tests only.

The graphic made when no template is named is always tested a little, with a short render at 29.97 frames a second.

The check for programs left running follows them from the test's own process. It relies on Vitest running each test file in a process of its own, as it does unless told otherwise, and it cannot see a program that has cut itself loose from the one that started it.

Some rules above are for the engine's author to keep, because the suite does not check them: a render stops when the drawing part has ended, a render cannot reach the network, alpha is straight, colour is BT.709, there is no sound track, a file already at `output` is replaced, earlier previews are left alone, and fonts have loaded before `ready`. How the messages behave is tested in `packages/engine-api/test/follow.test.ts`; an engine that uses `followHost` has that behaviour already.

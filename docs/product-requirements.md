# MotionWright: product requirements

Dec 28, 2026 · @Hossana Tito

## Summary

MotionWright is a free, open-source desktop app that turns a written brief into a motion graphics video. You edit the result by hand or by chat, with no IDE or terminal.

| Decision | Choice |
| --- | --- |
| Who it’s for | Developers who already have an AI coding plan |
| Videos it must do well | Product launches and promos, social shorts with captions, data and chart videos |
| Platforms | Windows 10 and 11 (64-bit) first, then a macOS beta |
| Built with | Tauri and Rust, with React and TypeScript screens |
| Engines | HyperFrames and Remotion on one timeline |
| AI tools | Claude Code, Codex, OpenCode or an API key |
| AI control | The user approves a storyboard before anything is built |
| Money | Free forever |
| Team and timing | One developer using AI coding tools; no deadline |

## Why it should exist

MotionWright’s case is that anyone can read, change and extend the whole app. The closest rival, HyperFrames Studio, is free to start but closed.

|  | MotionWright | [HyperFrames Studio](https://hyperframes.studio/features) |
| --- | --- | --- |
| App source code | Open | [Closed; only the framework is open](https://hyperframes.studio/about) |
| Community plugins | Core feature | None listed |
| Remotion | Runs beside HyperFrames in one video | [Converts Remotion projects](https://github.com/heygen-com/hyperframes) to HyperFrames |
| Your own Claude Code or Codex | Yes | Yes, on desktop |
| Exports on your computer | Unlimited | Unlimited |
| Paid features | None | $25 a month for credits, voice cloning, social publishing and more |

“No limits” alone won’t win people over, because Studio already exports without limits. Plugins and mixing engines are what it lacks.

[Kilnframe](https://alternativeto.net/software/kilnframe/about/) is a free, open-source alternative that makes code-based animations, but only inside Premiere Pro or DaVinci Resolve. MotionWright needs neither.

## First release

The first release takes a brief to a finished MP4. Each feature is done only when its last column is true.

### Creating

| Feature | What it does | Done when |
| --- | --- | --- |
| Set-up | Finds the user’s AI tools; downloads Chrome and FFmpeg | A new user reaches a blank project without a terminal |
| Brief and storyboard | Proposes scenes, timings and an engine for each graphic | Nothing is built until the user approves |
| Three style takes | Makes the opening scene three ways | The takes differ in layout, type and motion, not only colour |
| Brand kit | Saves logo, colours and fonts for reuse | New graphics use the kit without being told |
| Website link to video | Collects a page’s text, images, colours and fonts, including pages on localhost | The user sees what was collected and can remove any of it |
| Data import | Animates charts from a CSV or pasted table | Every number on screen matches the source |
| Self-check | The AI looks at its own frames and fixes faults | Cut-off text, overlaps and errors are fixed, or reported after three tries |

### Editing and export

| Feature | What it does | Done when |
| --- | --- | --- |
| Timeline | Move, trim, split, layer, volume, fades and undo | Every action can be undone, including AI changes |
| Hand edits | Change a graphic’s text, colours, fonts and speed | The change shows without calling the AI |
| Chat edits | Changes only the selected clip | Other clips and hand edits stay as they were |
| Every size | 16:9, 9:16 and 1:1 from one project | A text change appears in all three with nothing cut off |
| Captions | Whisper transcribes on the user’s computer | Words are timed, editable and styled by the brand kit |
| Export | Renders MP4 at up to 4K | There is no watermark, account or limit |

### Quality

- **Privacy.** No accounts and no tracking. Project content goes only to the AI tool the user picked.
- **Safety of work.** The project saves itself, and a crash loses no more than the last few seconds.
- **Speed.** Preview plays at 30 frames a second or better at 1080p on an ordinary laptop.
- **First success.** A new user exports a first video within 15 minutes, not counting downloads.
- **AI usage.** Every AI task shows its progress and can be stopped. If a plan runs out, the project stays editable and the user can switch to another AI tool.

### Not in this release

- **Next:** beat sync, a full template library and keyframe editing by hand. A few starter templates ship from the start.
- **Later or never:** AI avatars, AI footage, voice cloning, multicam, colour grading, cloud rendering, team editing, and mobile apps.

### It has failed if

- A user has to open a terminal
- A chat edit wipes out changes made by hand
- One AI company changing its rules stops the whole app working

### It has worked if

The app doesn’t track anyone, so success is measured by talking to testers and watching the public repository.

- Five early testers each export a video without help
- Three plugins are made by other people within three months of the first release
- People keep using it after their first video, judged by asking testers a month later

## Making a video

1. **Brief.** Describe the video, set its sizes and length, choose a brand kit, and add a website link, data, footage, sounds or references.
2. **Engine.** Choose HyperFrames, Remotion or Auto for the project.
3. **Storyboard.** The AI proposes scenes with timings. On Auto, it also recommends an engine for each graphic, with its reason in a sentence. You approve, reorder or rewrite everything before anything is built.
4. **Style.** The AI makes the opening scene three ways and you pick one, or ask for three more.
5. **Build and check.** The AI makes the remaining graphics, looks at its own frames, and fixes overlapping text, cut-off elements and errors.
6. **Edit.** Adjust by hand, or select a clip and ask for a change. Only that clip is rebuilt.
7. **Export.** The video renders on your computer to MP4, in every size you chose.

Auto starts from simple rules. It picks HyperFrames for kinetic text, promos and website-style motion, and Remotion for data-driven videos, many variations or existing React components.

The editor would look roughly like this:

```
+-----------+---------------------------+---------------+
| Media     |                           | Selected clip |
|  Footage  |                           |  Text         |
|  Sounds   |         Preview           |  Colour       |
|  Refs     |                           |  Font, speed  |
|  Graphics |                           +---------------+
|           |      |<  Play  >|         | Chat          |
|           |                           | "Make the     |
|           |                           |  title slower"|
+-----------+---------------------------+---------------+
| Graphics  |  [Title: HF]      [Chart: Remotion]       |
| Footage   |  [Clip 1        ][Clip 2              ]   |
| Sound     |  [Music                               ]   |
+-------------------------------------------------------+
```

## Approaches

One shared timeline is the chosen approach, because users learn one editor and can mix both engines in a video.

| Approach | Gains | Costs |
| --- | --- | --- |
| **One shared timeline (chosen)** | One editor; engines can be mixed; a new engine can be added later | Previews from two engines must stay in sync |
| One engine per project | Simplest preview and export | Two editors to build and maintain; no mixing |
| HyperFrames only | Least work; fully open-source stack | Loses Remotion’s strengths in data videos and React components |

## One timeline, two engines

Each graphic is a clip that remembers which engine made it, so the editor treats all clips the same way.

*Diagram: Both engines feed one timeline (how the parts fit together)*

+ AI agent · Reads the brief and references, then makes each graphic
+ Your imports · Footage, sounds, images
+ HyperFrames graphic · Kinetic text and promos
+ Remotion graphic · Data and many variations
+ One timeline (highlighted) · Every clip is moved, trimmed and layered here, by hand or by chat
+ Preview · One clock drives both engines, · the footage and the sound
+ Export · Each engine renders its own clips, · then FFmpeg combines everything
+ AI agent → HyperFrames graphic
+ AI agent → Remotion graphic
+ HyperFrames graphic → One timeline
+ Remotion graphic → One timeline
+ Your imports → One timeline
+ One timeline → Preview
+ One timeline → Export

- **Project files.** A project is an ordinary folder holding the timeline, the imported media, and one subfolder of source code per graphic.
- **Hand edits.** Every graphic exposes its text, colours, fonts and timing as settings. Changing one doesn’t call the AI.
- **Chat edits.** The AI only touches the selected graphic. Settings you changed by hand are kept unless you ask to replace them.
- **Undo.** Every AI change saves a version first, so one click brings the old one back.
- **Preview.** Graphics play live while you edit. In the background, Chrome renders the exact version and the editor swaps it in, so playback matches the export.
- **Export.** Graphics render with transparent backgrounds. Unchanged ones are reused, so a second export is faster.

The limit of this approach is that a graphic can sit over footage but can’t distort the footage beneath it. Fades and wipes between clips belong to the timeline.

## Built with Tauri and Rust

Rust runs the app, but HyperFrames and Remotion are JavaScript tools that render in Chrome. The app therefore still needs Node, a headless Chrome and FFmpeg alongside it.

| Part | Built with |
| --- | --- |
| Project files, undo, imports, media streaming, password store | Rust |
| Starting and stopping the AI tools, renders and FFmpeg | Rust |
| Editor screens and timeline | TypeScript and React, inside Tauri’s window |
| HyperFrames and Remotion | A Node helper process that Rust controls |
| Final frames | Headless Chrome, driven by the Node helper |

- **Different web engines.** Tauri’s window uses [Chromium on Windows but WebKit on macOS and Linux](https://v2.tauri.app/reference/webview-versions/), while exports always use Chrome. Fonts, blurs and 3D effects can differ, which is why the editor swaps in Chrome’s version.
- **Downloads.** The installer stays small. Chrome and FFmpeg download on first launch, with progress shown.
- **Node.** The app ships a normal Node runtime. Packing the engines into [a single file, as Tauri’s guide does](https://v2.tauri.app/learn/sidecar-nodejs/), is riskier because they load other programs and files as they run.
- **Large footage.** Rust streams video to the editor in small pieces. Tauri’s built-in file loading has [a reported crash when seeking in multi-gigabyte videos](https://github.com/mauritzn/tauri-asset-bug).

Electron was the alternative. It includes Chromium and Node, so preview and export would match more easily, but every install is larger and Rust would play a smaller part.

## Connecting your AI tools

Being open source makes ChatGPT plans usable here. Claude plans should work through Claude Code itself, but one point needs Anthropic’s confirmation.

| Tool | How the app connects | What it uses |
| --- | --- | --- |
| Claude Code | Runs the unmodified Claude Code on the user’s computer; sign-in happens in Anthropic’s own flow | The user’s Claude plan or API key |
| Codex | [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source), feeding [Codex app-server](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server) | The user’s ChatGPT Plus or Pro plan |
| OpenCode | Its embeddable SDK | API keys or local models, not a Claude plan |
| API key | Direct connection | Pay as you go |

**Rules that protect users’ accounts**

- The app never reads, copies or stores a Claude login, and has no Claude sign-in screen of its own.
- It never pretends to be another app.
- It works only when the user asks, not in unattended loops.
- An API key option always exists, so no single company’s rules can stop the app.

**To confirm with Anthropic.** [Its legal page](https://code.claude.com/docs/en/legal-and-compliance) lets users sign in to unmodified Claude Code with their own plan. It also bars developers from routing requests through users’ plans on their behalf. This design aims for the first, but Anthropic decides, and it can enforce without notice.

## Licences and safety

HyperFrames can ship inside the app. Remotion is an optional add-on, because it isn’t open source.

- **App licence.** Apache 2.0, the same as [HyperFrames](https://github.com/heygen-com/hyperframes).
- **Remotion.** The user turns it on and the app downloads it then. Until that happens, Auto uses HyperFrames and says when Remotion would suit better. The app states that [companies of four or more people need a paid licence](https://www.remotion.dev/docs/license/pricing).
- **Remotion’s $600 editor kit is ruled out.** Its [source can’t be published in an open-source project](https://www.remotion.dev/docs/editor-starter/faq), so the timeline is ours to build.
- **HyperFrames’ editor parts are usable.** Its [timeline, inspector and player](https://hyperframes.heygen.com/packages/studio) can be reused, though they are building blocks rather than a finished editor.

AI-written code is treated as untrusted:

- Graphics run in a sandbox with no access to the user’s files or the internet, apart from that project’s own media.
- The AI agent can only change files inside the open project.
- API keys are kept in the computer’s own password store.

## Plugins

Plugins open in stages, starting with the kinds that are safest and easiest to make.

| Plugin | Example | Opens to the community |
| --- | --- | --- |
| Template and graphics packs | A set of lower thirds | First release |
| Transitions and effects | A wipe or a film-grain layer | First release |
| Animation engines | Manim or Three.js | After the first release |

- **Format.** A plugin is a folder with a short description file. People install it from a Git link or a zip file.
- **Sharing.** A list in the MotionWright repository is enough to begin with. There is no store to run.
- **Safety.** Templates and effects run in the same sandbox as AI-written graphics. Engines run programs on the user’s computer, so installing one shows a clear warning.
- **Engines from day one, internally.** HyperFrames and Remotion both connect through the engine plugin design. It opens to others once those two have proved it works.

## Build order

Each stage ends with something that works, because one person is building this without a deadline.

1. **Sync test.** A throwaway build in Tauri on Windows plays one HyperFrames clip, one Remotion clip, footage and sound. It passes if everything stays within one frame for 60 seconds, transparent graphics sit correctly over footage, and the export matches the preview.
2. **Editor.** Timeline, imports, hand edits, undo and export, with HyperFrames only.
3. **AI.** Storyboard, build, self-check and chat edits, using Claude Code or an API key.
4. **Creating.** Brand kit, three takes and website link. **Share an early preview here**, to learn what people use before building the rest.
5. **Shorts and data.** Every size, captions and data import.
6. **More tools.** Remotion with Auto, then Codex and OpenCode.
7. **Plugins and first release.** Templates, transitions, a signed Windows installer and automatic updates.
8. **macOS beta.** Volunteers test it on their Macs.

From stage 2, GitHub also builds the Mac version and compares screenshots automatically. That catches many Mac display problems before the beta, but doesn’t replace a person testing it.

## Settled choices

- **Name.** MotionWright. It was free on npm and crates.io on 28 December 2026, but trademarks, web addresses and social handles haven’t been checked.
- **Licence.** Apache 2.0.
- **Remotion.** An add-on, not built in.
- **Engine plugins.** They open to the community after the first release.
- **Captions.** English first, with other languages marked experimental.
- **Left to the builder.** The project file format, how the preview clock works, and which FFmpeg build and Whisper model to ship.

## Risks

| Risk | What we do about it |
| --- | --- |
| Two engines won’t stay in sync | Test it first; if it fails, revisit Electron or play pre-rendered graphics only |
| Anthropic objects to how the app runs Claude Code | Ask before release; API keys, Codex and OpenCode still work |
| One person, large scope | Every stage works on its own; share the preview at stage 4 |
| Previews look different on a Mac | Compare screenshots automatically; ask volunteers to test |
| HyperFrames changes and breaks the app | Lock to one tested version and upgrade on purpose |
| HyperFrames Studio adds plugins | Compete on being fully open and running both engines |

## Before the first release

- [ ] Check MotionWright for trademarks, then reserve the npm, crates.io, GitHub and web names
- [ ] Ask Anthropic whether this way of running Claude Code is allowed
- [ ] Ask Remotion whether an open-source app may offer it as an add-on; [its FAQ](https://www.remotion.dev/docs/license/faq) doesn’t cover this
- [ ] Apply for free Windows signing through [SignPath Foundation, or use the Microsoft Store](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options)
- [ ] Budget for an [Apple developer account at $99 a year](https://v2.tauri.app/distribute/sign/macos/) before the macOS beta

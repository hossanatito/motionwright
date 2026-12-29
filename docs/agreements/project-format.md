# The project format

One of the three shared agreements in the [build design](../superpowers/specs/2026-12-28-motionwright-design.md). The types live in `crates/mw-project`, which also reads and checks the files. `packages/engine-api` copies the setting shapes written here.

This is format 1. It defines the files, the edits, and how edits, undo and saving work.

## The folder

A project is an ordinary folder.

```
My launch video/
  motionwright.json        The timeline and project settings
  media/                   Imported footage, sounds and images
  graphics/
    title-a1b2/
      graphic.json         Engine, length, settings and their values
      src/                 The graphic's source code, in its engine's own form
  .motionwright/
    open.lock              Held by the app that has the project open
    history/
      journal.jsonl        Changes that are not saved in the files above yet
      …                    Files that were put aside or replaced, and saved versions of graphics
    cache/                 Rendered graphics, thumbnails, waveforms (safe to delete)
```

A project names a graphic by the `id` inside its `graphic.json`, not by the folder's name. A full example is in `crates/mw-project/tests/fixtures/launch-video/`.

Besides `graphic.json`, everything in a graphic's folder belongs to the graphic. The engine writes only in `src/`; Rust copies in the pictures the user picks for that graphic alone. [Commands](commands.md) says how a graphic is made.

Opening a project deletes nothing. A graphic's folder is kept when nothing uses it any more, for example after an undo, but the app then does not list the graphic.

On Windows and macOS `media/Logo.png` and `media/logo.png` are one file. So that a project can move between computers, two paths that differ only in large and small letters mean the same file everywhere.

## Common to both files

- They are UTF-8 JSON. Field names are camelCase. A byte order mark and Windows line endings are accepted.
- `formatVersion` is `1`.
- Times and lengths are whole frames at the project's frame rate, from 0 to 4294967295.
- Ids of projects, tracks, clips, media and graphics are UUIDs written as lowercase hyphenated strings.
- Every field below must be present unless the table gives a default or says it is optional.
- A **name id** (a size's, an engine's or a setting's `id`) is 1 to 64 ASCII letters, digits, `.`, `-` or `_`, and does not start with a dot.
- A file of the current format may hold fields the app does not know. They are ignored, not refused, and are gone after the app next saves the file.
- An unknown `type`, `kind` or other listed word is not ignored: the file is reported as damaged.

## motionwright.json

```json motionwright.json
{
  "formatVersion": 1,
  "id": "1b6f0c52-3a0e-4d4b-9f57-0f4f3c9a1e01",
  "name": "My launch video",
  "frameRate": { "num": 30, "den": 1 },
  "sizes": [
    { "id": "16x9", "width": 1920, "height": 1080 },
    { "id": "9x16", "width": 1080, "height": 1920 },
    { "id": "1x1", "width": 1080, "height": 1080 }
  ],
  "tracks": [
    {
      "id": "2c7a1d63-4b1f-4e5c-8a68-1a5a4dab2f01",
      "kind": "footage",
      "name": "Footage",
      "muted": false,
      "hidden": false,
      "clips": [
        {
          "id": "3d8b2e74-5c2a-4f6d-9b79-2b6b5ebc3a01",
          "source": { "type": "media", "mediaId": "5faf4a96-7e4c-418f-9d9b-4d8d7ade5c01" },
          "start": 0,
          "length": 90,
          "trimStart": 15,
          "speedPercent": 100,
          "volumePercent": 80,
          "fadeIn": 10,
          "fadeOut": 0,
          "fit": "cover",
          "transitionIn": null
        },
        {
          "id": "3d8b2e74-5c2a-4f6d-9b79-2b6b5ebc3a02",
          "source": { "type": "media", "mediaId": "5faf4a96-7e4c-418f-9d9b-4d8d7ade5c03" },
          "start": 75,
          "length": 75,
          "trimStart": 0,
          "speedPercent": 100,
          "volumePercent": 100,
          "fadeIn": 0,
          "fadeOut": 15,
          "fit": "contain",
          "transitionIn": { "matte": "6ab05ba7-8f5d-4290-8eac-5e9e8bef6d02", "length": 15 }
        }
      ]
    },
    {
      "id": "2c7a1d63-4b1f-4e5c-8a68-1a5a4dab2f02",
      "kind": "graphics",
      "name": "Graphics",
      "muted": false,
      "hidden": false,
      "clips": [
        {
          "id": "3d8b2e74-5c2a-4f6d-9b79-2b6b5ebc3a03",
          "source": { "type": "graphic", "graphicId": "6ab05ba7-8f5d-4290-8eac-5e9e8bef6d01" },
          "start": 0,
          "length": 90,
          "trimStart": 0,
          "speedPercent": 100,
          "volumePercent": 100,
          "fadeIn": 0,
          "fadeOut": 12,
          "fit": "cover",
          "transitionIn": null
        }
      ]
    },
    {
      "id": "2c7a1d63-4b1f-4e5c-8a68-1a5a4dab2f03",
      "kind": "sound",
      "name": "Music",
      "muted": false,
      "hidden": false,
      "clips": [
        {
          "id": "3d8b2e74-5c2a-4f6d-9b79-2b6b5ebc3a04",
          "source": { "type": "media", "mediaId": "5faf4a96-7e4c-418f-9d9b-4d8d7ade5c02" },
          "start": 0,
          "length": 150,
          "trimStart": 0,
          "speedPercent": 100,
          "volumePercent": 60,
          "fadeIn": 15,
          "fadeOut": 30,
          "fit": "cover",
          "transitionIn": null
        }
      ]
    }
  ],
  "media": [
    {
      "id": "5faf4a96-7e4c-418f-9d9b-4d8d7ade5c01",
      "file": "media/clip.mp4",
      "kind": "video",
      "length": 120,
      "width": 64,
      "height": 36,
      "hasAudio": true
    },
    {
      "id": "5faf4a96-7e4c-418f-9d9b-4d8d7ade5c02",
      "file": "media/music.m4a",
      "kind": "audio",
      "length": 300,
      "hasAudio": true
    },
    {
      "id": "5faf4a96-7e4c-418f-9d9b-4d8d7ade5c03",
      "file": "media/logo.png",
      "kind": "image",
      "width": 16,
      "height": 16,
      "hasAudio": false
    }
  ]
}
```

### The project

| Field | Type | Meaning |
| --- | --- | --- |
| `formatVersion` | number | `1` |
| `id` | id | |
| `name` | string | |
| `frameRate` | object | Frames per second as `num / den`. A new project has `30 / 1` |
| `sizes` | list | The sizes the project exports |
| `tracks` | list | The first track is at the back |
| `media` | list | The imported files |

A size has `id` (such as `"16x9"`), `width` and `height` in pixels. A new project has one, the shape the user picks: `16x9` (1920×1080), `9x16` (1080×1920) or `1x1` (1080×1080). The format allows more, but the app of Phase 1 makes only projects with one.

### A track

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `id` | id | | |
| `kind` | `"graphics"`, `"footage"` or `"sound"` | | See below |
| `name` | string | | |
| `muted` | yes/no | `false` | Its sound is off |
| `hidden` | yes/no | `false` | Its picture is off |
| `clips` | list | | In any order |

Graphics tracks and footage tracks both hold graphics, videos and images; which of the two a track is only labels it. A sound track holds sounds and videos, only ones whose `hasAudio` is true; it holds no graphics and no images.

### A clip

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `id` | id | | |
| `source` | object | | `{ "type": "graphic", "graphicId": id }` or `{ "type": "media", "mediaId": id }` |
| `start` | frames | | Where the clip begins on the timeline |
| `length` | frames | | How long it lasts **on the timeline** |
| `trimStart` | frames | `0` | How far into the source it begins, counted in project frames |
| `speedPercent` | number | `100` | 200 plays twice as fast |
| `volumePercent` | number | `100` | |
| `fadeIn` | frames | `0` | |
| `fadeOut` | frames | `0` | |
| `fit` | `"cover"` or `"contain"` | `"cover"` | Fill the frame and crop, or show the whole picture |
| `transitionIn` | object or `null` | `null` | `{ "matte": graphic id, "length": frames }` |

### How a clip plays

**Which source frame.** Count a clip's frames on the timeline from 0. Timeline frame `i` of a clip shows source frame `trimStart + floor(i × speedPercent / 100)`, and its sound follows at the same speed. `length` is timeline time, so changing the speed does not move the clip's ends; it changes how much of the source is used. `trimStart` is a position in the source and is not scaled by speed. A 60-frame clip at 200% with `trimStart` 30 uses source frames from 30 up to 150.

**Files at another rate.** Source frames, `trimStart` and a media `length` are all counted in project frames, whatever the file's own rate. Source frame `f` shows the last picture of the file whose time is at or before `f × den / num` seconds from the file's start, allowing 1 millisecond, because MKV and WebM files store times rounded to a millisecond. In a 30 fps project, frames 0 to 7 of a 24 fps file show its pictures 0 0 1 2 3 4 4 5. Preview and export must both do this; FFmpeg's `fps` filter does not by default.

**A graphic shorter than its clip** holds its last frame for the rest of the clip. The exporter repeats that frame itself: the app never asks an engine to draw outside frames 0 to `length − 1`. A preview page asked for a later frame shows the last one.

**Fades.** `fadeIn` and `fadeOut` are linear. They affect the picture, to transparent, and the sound, to silence, on top of the clip's volume. With `i` counted as above, the fade-in multiplies by `i / fadeIn` while `i` is below `fadeIn`, and the fade-out multiplies by `(length − i) / fadeOut` while `length − i` is below `fadeOut`.

### Transitions

`transitionIn` reveals its clip over the earlier clip on the same track, through a black-and-white graphic, the matte.

- The matte's brightness is read. White shows the new clip, black shows the old one, and grey shows a mix in proportion. Transparent counts as black.
- The matte is retimed to the transition's `length`: at transition frame `i`, counted from 0 at the new clip's start, the frame used is matte frame `floor(i × matteLength / transitionLength)`, where `matteLength` is the matte graphic's `length`.
- The two clips may **overlap** by exactly `length` frames. Their sounds then crossfade linearly: over an overlap of `n` frames, at frame `i`, counted from 0 at the later clip's start, the new clip's sound is at `i / n` and the old one's at `1 − i / n`, on top of their volumes and fades.
- Or they may only **touch**, the earlier one ending on the frame where the later one starts. The old clip's last frame is then held under the matte, and the new clip's sound starts at once.

### Cases to test against

`docs/agreements/fixtures/timing.json` holds worked cases of "How a clip plays" and of a transition's sound. The preview and the export are both tested against it, so they cannot disagree. It is a list; each case has:

| Field | Meaning |
| --- | --- |
| `about` | What the case shows |
| `clip` | A clip, with every field written |
| `timelineFrame` | A frame of the timeline inside the clip, counted from the timeline's start and not the clip's |
| `sourceFrame` | The source frame by the sum above. It may lie past the end of a graphic |
| `opacity` | What the fades leave of the picture, 0 to 1 |
| `volume` | The clip's volume times its fades, 0 to 2 |

These follow from the clip alone. Two kinds of case say more, because more than the clip is needed:

| Field | Only when | Meaning |
| --- | --- | --- |
| `sourceLength`, `shownFrame` | The clip shows a graphic | The graphic's length, and the frame of it that is seen: `sourceFrame`, or the last frame once that is past the end |
| `neighbour`, `mixedVolume` | The clip has a transition, or is under one | The other clip on the track, and `volume` once the crossfade is taken into account |

Compare opacities and volumes with a small allowance, such as 0.000001, because decimals are not exact.

### A media item

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | id | |
| `file` | string | Path from the project folder, under `media/`, with `/` separators |
| `kind` | `"video"`, `"audio"` or `"image"` | |
| `length` | frames, optional | Length of a video or sound in project frames at 100% speed, rounded down but at least 1 |
| `width`, `height` | pixels, optional | |
| `hasAudio` | yes/no | |

## graphic.json

```json graphic.json
{
  "formatVersion": 1,
  "id": "6ab05ba7-8f5d-4290-8eac-5e9e8bef6d01",
  "name": "Title",
  "engine": { "id": "hyperframes", "version": "0.1.0" },
  "length": 90,
  "settings": [
    { "id": "headline", "label": "Headline", "group": "text", "type": "text", "default": "Hello", "maxLength": 80 },
    { "id": "size", "label": "Text size", "group": "other", "type": "number", "default": 96, "min": 24, "max": 200, "step": 1 },
    { "id": "spacing", "label": "Letter spacing", "group": "other", "type": "number", "default": 0.5 },
    { "id": "accent", "label": "Accent colour", "group": "colour", "type": "colour", "default": "#FF6600" },
    { "id": "shadow", "label": "Shadow", "group": "other", "type": "toggle", "default": true },
    {
      "id": "align",
      "label": "Alignment",
      "group": "other",
      "type": "choice",
      "default": "centre",
      "options": [
        { "value": "left", "label": "Left" },
        { "value": "centre", "label": "Centre" }
      ]
    },
    { "id": "font", "label": "Font", "group": "font", "type": "font", "default": "Inter" },
    { "id": "logo", "label": "Logo", "group": "other", "type": "image", "default": null },
    { "id": "delay", "label": "Delay in frames", "group": "timing", "type": "number", "default": 0, "min": 0 }
  ],
  "values": {
    "headline": "Meet MotionWright",
    "size": 120,
    "shadow": false,
    "logo": "media/logo.png"
  },
  "editedByHand": ["headline", "size"]
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `formatVersion` | number | `1` |
| `id` | id | What clips and transitions name |
| `name` | string | |
| `engine` | object | `id` and `version` of the engine plugin that made it. The version is the plugin's; its manifest names the version of the engine it carries |
| `length` | frames | The graphic's own length |
| `settings` | list | What can be edited, in the order the screen lists it |
| `values` | object | Setting id to value. A setting not listed has its default |
| `editedByHand` | list of setting ids | The values the user chose |

### A setting

Every setting has `id`, `label`, `group` (`"text"`, `"colour"`, `"font"`, `"timing"` or `"other"`) and `type`. The fields that go with the type sit beside these, in the same object.

| `type` | Other fields | A value is |
| --- | --- | --- |
| `"text"` | `default` string; `maxLength` optional, counted in Unicode characters | string |
| `"number"` | `default` number; `min`, `max`, `step` optional numbers | number |
| `"colour"` | `default` | string, `#RRGGBB` or `#RRGGBBAA` |
| `"toggle"` | `default` yes/no | `true` or `false` |
| `"choice"` | `default` string; `options`, a list of `{ "value", "label" }` | string, one of the option values |
| `"font"` | `default` string | string, a font family name (see below) |
| `"image"` | `default`, a string or `null`; it must be written | string: a picture's path, or `""` for no picture |

A picture's path is relative and uses `/`. One that starts `media/` is in the project's `media` folder; any other is inside the graphic's own folder.

A font's file is one shipped with the app or one in the graphic's own folder. Brand fonts come in Phase 3.

A whole number is written without a decimal point: `80`, not `80.0`. `step` guides the control on screen; a value need not be a multiple of it.

## Rules

There are two kinds of rule. **File rules** can be checked from one file alone, and a file that breaks one is refused. **Project rules** need the other files; breaking one is reported on the clip concerned, and the project still opens.

Each broken rule is reported with its place, such as `tracks[0].clips[2].length`, and a sentence for the user.

### File rules

The app checks these when it reads a file, and after every edit, so it never saves a file that breaks one.

#### motionwright.json

- `formatVersion` is 1.
- The frame rate's `num` and `den` are above zero, and `num / den` is from 1 to 240 frames a second.
- There is at least one size. A size's `id` is a name id. Widths and heights are even, because H.264 needs even sides, and from 16 to 8192.
- No two tracks, clips, media items or sizes share an id. Clip ids are unique across the whole project.
- A media `file` starts with `media/` and stays there. It has no empty, `.` or `..` parts, no backslash, drive letter, or any of `: * ? " < > |` or control characters. No part ends with a dot or a space, or is a name Windows keeps for a device, such as `CON` or `nul.txt`.
- A video or sound `length`, when given, is above zero.
- A media `width` or `height`, when given, is at least 1.
- A clip's `length` is above zero, and `start + length` is at most 4294967295.
- `speedPercent` is from 10 to 1000. `volumePercent` is at most 200.
- `fadeIn` is at most `length`, and so is `fadeIn + fadeOut`.
- Graphics and footage tracks hold no sounds (media of kind `audio`). Sound tracks hold no graphics, no images, and no media whose `hasAudio` is false, sounds as well as videos.
- A media clip's `mediaId` is in the project's `media`.
- A clip of a video or sound with a known length does not run past it: `trimStart + length × speedPercent / 100` is at most the media's `length`. Images have no such limit. So a clip that uses its whole file must be trimmed in the same request that speeds it up.
- Clips on a track do not overlap, except as a transition allows: exactly two clips, the later one beginning exactly `transitionIn.length` frames before the earlier one ends, and ending no sooner than it.
- A clip with a transition has a clip on the same track that reaches its start.
- A transition's `length` is from 1 to its clip's `length`.
- Sound tracks have no transitions; use fades.

#### graphic.json

- `formatVersion` is 1.
- `engine.id` is a name id, `engine.version` is not empty, and `length` is above zero.
- Each setting's `id` is a name id, and no two are the same.
- A number setting's `default`, `min`, `max` and `step` are finite. `step` is above zero. `min` is not above `max`.
- A choice has at least one option and no option value twice.
- An image setting has a `default`, which may be `null`.
- Every default and every stored value fits its setting: the right type, within `maxLength`, or within `min` and `max`; a colour written as `#RRGGBB` or `#RRGGBBAA`; a listed choice; a picture path that stays inside the project.
- `values` names only settings that exist.
- `editedByHand` names only settings that exist and have a stored value.

### Project rules

Phase 1 checks these after reading every file, and again after each edit. None of them stops the project opening; each is reported, on the clip concerned where there is one.

- A media clip's file is missing from disk.
- A clip's `graphicId`, or its transition's `matte`, names no graphic in `graphics/`.
- A graphic's `graphic.json` is damaged, breaks a file rule or is from a newer MotionWright. It is reported on the clips that use the graphic, as a missing graphic is, and the file is not changed.
- Two graphic folders share an `id`. The problem is reported, and the folder whose name sorts first is used.
- A picture setting names a file that is missing. It is reported on the clips that show the graphic, as missing media is.
- A font setting names a family that is neither shipped with the app nor in the graphic's folder.
- A graphic's engine is not installed, or the installed version cannot read the graphic. The graphic is reported and keeps its last render, if there is one.
- A graphic clip runs past its graphic: `trimStart + length × speedPercent / 100` is more than the graphic's `length`. The graphic holds its last frame.

A path, or a link on disk, is never followed outside the project folder.

## Opening a file

1. `formatVersion` is read first, on its own.
2. A number above the one the app knows means a newer MotionWright made the file. It is refused (`tooNew`), and the rest is not looked at.
3. A file that is cut off, not JSON, without a format number, or the wrong shape is refused (`damaged`).
4. A file that breaks a file rule is refused (`invalid`, with every problem found).

Nothing else refuses a file, and a refused file is never changed. A refused `graphic.json` does not stop its project opening. A damaged or missing file of which there is a whole copy is not refused, but [put right](#after-a-crash).

One app at a time has a project open. It holds `.motionwright/open.lock`; the file may stay behind and means nothing by itself.

## Saving

There is no save button. Every change is written to `journal.jsonl` at once, and to the project's own files about a second later. If that fails, the app tries again every two seconds, and says which file cannot be written. The other files are saved all the same.

A file is never changed in place. The new text goes into a file with `.new` after its name, which then takes the place of the old one, so there is always a whole file. While the file itself is gone and `.new` is the last whole copy, a save writes to `.newer` instead.

If another program has changed a file since the app last read or wrote it, that version is copied to `.motionwright/history/` before it is replaced, such as `motionwright 2026-12-29 14.05.33.json` or `title-a1b2 2026-12-29 14.05.33.json`. The problems of the project then name the copy. The app reads the project's files only when it opens the project.

### The journal

Each line of `journal.jsonl` is one step: `files` lists the files that the step changes. Each has its path (`file`), its whole new content (`content`), and two fingerprints, 64-bit FNV-1a of the file's bytes: of the file on the disk when the line was written (`was`, empty if there was none) and of the file that a save makes of the content (`is`). It is emptied once everything is saved.

### After a crash

When a project is opened:

1. A `motionwright.json` or `graphic.json` that is missing or damaged comes back from its `.new`, if that is whole.
2. The journal's newest content of each file is put back, if the file on the disk is one of the versions that the journal tells of, or is missing or damaged.
3. A file that another program has changed since keeps that program's version. The unsaved changes to the other files are still put back, unless a clip would then lose its graphic or outlast it. In that case none are, except those to files that are missing or damaged.
4. If anything was not put back, or part of the journal cannot be read, the journal is kept as `journal-unused.jsonl` in the same folder. A damaged file is kept there too.

The problems of the project say all of this, with the names of what was kept.

## Edits

The list covers changes to the timeline and hand edits to graphics. An AI change to a graphic is not one of these: it replaces the graphic's folder, after a version of the folder is saved. So `setGraphicValue` always means a hand edit.

The screens send edits in a request whose edits are undone and redone together. `label` is what the undo button says. The file rules hold for the result of the whole request, so the edits inside it may pass through states that would break them: adding a transition and sliding the clip to overlap is one request.

```json editRequest
{
  "label": "Move clip",
  "edits": [{ "type": "moveClip", "clipId": "00000000-0000-4000-8000-0000000000c1", "trackId": "00000000-0000-4000-8000-0000000000a1", "start": 30 }]
}
```

`docs/agreements/fixtures/edits.json` holds requests and whether each is accepted. Whatever applies edits is tested against it: Rust, and the stand-in for Rust that the screens are built with. `start` names the project that every case starts from. Each case has a `name`, a `request`, and `accepted`. A refused request changes nothing. Some are refused because Rust cannot even read them, such as one with a fraction of a frame.

### Undo

A request is one undo step, and the last 200 can be undone. A new step ends what could be redone. A request without edits is no step. Undo covers the timeline and the graphics' settings; it does not delete or bring back files. The steps are kept only while the project is open.

### renameProject

Gives the project a new name.

```json edit
{ "type": "renameProject", "name": "Spring launch" }
```

### setSizes

Replaces the whole list of sizes.

```json edit
{
  "type": "setSizes",
  "sizes": [{ "id": "16x9", "width": 1920, "height": 1080 }]
}
```

### addTrack

Puts a track at position `index` in the list; 0 is the back. An index past the end of the list is refused.

```json edit
{
  "type": "addTrack",
  "index": 0,
  "track": {
    "id": "00000000-0000-4000-8000-0000000000a1",
    "kind": "footage",
    "name": "B-roll",
    "muted": false,
    "hidden": false,
    "clips": []
  }
}
```

### removeTrack

Removes a track and its clips.

```json edit
{ "type": "removeTrack", "trackId": "00000000-0000-4000-8000-0000000000a1" }
```

### moveTrack

Moves a track so that it ends up at position `index`. An index with no track is refused.

```json edit
{ "type": "moveTrack", "trackId": "00000000-0000-4000-8000-0000000000a1", "index": 2 }
```

### updateTrack

Changes a track's name, mute or hidden switch. Leave out what stays as it is.

```json edit
{ "type": "updateTrack", "trackId": "00000000-0000-4000-8000-0000000000a1", "hidden": true }
```

### addMedia

Adds an imported file, already copied into `media/`.

```json edit
{
  "type": "addMedia",
  "item": {
    "id": "00000000-0000-4000-8000-0000000000b1",
    "file": "media/interview.mp4",
    "kind": "video",
    "length": 900,
    "width": 1920,
    "height": 1080,
    "hasAudio": true
  }
}
```

### removeMedia

Takes a file off the list. It is refused while a clip uses the file, or while a graphic that a clip or a transition uses names it in a value or a default, in large or small letters. The file stays on disk, so that undo works.

```json edit
{ "type": "removeMedia", "mediaId": "00000000-0000-4000-8000-0000000000b1" }
```

### addClip

Puts a clip on a track.

```json edit
{
  "type": "addClip",
  "trackId": "00000000-0000-4000-8000-0000000000a1",
  "clip": {
    "id": "00000000-0000-4000-8000-0000000000c1",
    "source": { "type": "media", "mediaId": "00000000-0000-4000-8000-0000000000b1" },
    "start": 0,
    "length": 60,
    "trimStart": 0,
    "speedPercent": 100,
    "volumePercent": 100,
    "fadeIn": 0,
    "fadeOut": 0,
    "fit": "cover",
    "transitionIn": null
  }
}
```

### removeClip

Removes a clip.

```json edit
{ "type": "removeClip", "clipId": "00000000-0000-4000-8000-0000000000c1" }
```

### moveClip

Moves a clip to a track and a start frame.

```json edit
{ "type": "moveClip", "clipId": "00000000-0000-4000-8000-0000000000c1", "trackId": "00000000-0000-4000-8000-0000000000a1", "start": 30 }
```

### trimClip

Sets where a clip starts, how long it lasts and how far into the source it begins, all at once.

```json edit
{
  "type": "trimClip",
  "clipId": "00000000-0000-4000-8000-0000000000c1",
  "start": 15,
  "length": 45,
  "trimStart": 15
}
```

### splitClip

Cuts a clip in two at timeline frame `at`, which is strictly inside the clip: after `start` and before `start + length`.

- The first part keeps the id, `fadeIn` and `transitionIn`, and has no fade-out.
- The second part gets `newClipId`, starts at `at`, keeps `fadeOut`, and has no fade-in and no transition. Its `trimStart` is `trimStart + floor((at − start) × speedPercent / 100)`.
- Both keep the source, speed, volume and fit.
- A fade or transition longer than its part is shortened to the part's length.
- The result keeps the file rules like any other. A split inside an overlap with a neighbouring clip is refused, because the neighbour would overlap one of the parts with no matching transition.

For example, a clip with `start` 30, `length` 90, `trimStart` 10, `speedPercent` 150, `fadeIn` 40, `fadeOut` 12 and a transition of length 15 from a clip it touches, split at 61:

| | `start` | `length` | `trimStart` | `fadeIn` | `fadeOut` | `transitionIn` |
| --- | --- | --- | --- | --- | --- | --- |
| Before | 30 | 90 | 10 | 40 | 12 | length 15 |
| First part | 30 | 31 | 10 | 31 | 0 | length 15 |
| Second part | 61 | 59 | 56 | 0 | 12 | `null` |

The second `trimStart` is `10 + floor(31 × 1.5)`, which is 56.

Both parts of a split graphic clip go on showing the same graphic, so changing it changes both. When the user, or a chat edit, changes one clip only, the app first copies the graphic for that clip and points the clip at the copy.

```json edit
{
  "type": "splitClip",
  "clipId": "00000000-0000-4000-8000-0000000000c1",
  "at": 30,
  "newClipId": "00000000-0000-4000-8000-0000000000c2"
}
```

### updateClip

Changes `speedPercent`, `volumePercent`, `fadeIn`, `fadeOut` or `fit`. Leave out what stays as it is.

```json edit
{ "type": "updateClip", "clipId": "00000000-0000-4000-8000-0000000000c1", "speedPercent": 150, "fadeOut": 12 }
```

### setTransition

Adds or changes a clip's transition, or removes it with `null`. `transition` may not be left out.

```json edit
{
  "type": "setTransition",
  "clipId": "00000000-0000-4000-8000-0000000000c1",
  "transition": { "matte": "00000000-0000-4000-8000-0000000000d1", "length": 15 }
}
```

```json edit
{ "type": "setTransition", "clipId": "00000000-0000-4000-8000-0000000000c1", "transition": null }
```

### setClipGraphic

Points a graphic clip at another graphic, such as a copy made for that clip alone. It is refused on a media clip. The clip's start, length, trim and speed stay as they are; if the new graphic is shorter or missing, the project rules report it. A hand edit of the copy goes in the same request.

```json edit
{ "type": "setClipGraphic", "clipId": "00000000-0000-4000-8000-0000000000c2", "graphicId": "00000000-0000-4000-8000-0000000000d2" }
```

### setGraphicValue

Records a value the user chose by hand: it goes into `values` and the setting's id into `editedByHand`.

```json edit
{
  "type": "setGraphicValue",
  "graphicId": "00000000-0000-4000-8000-0000000000d1",
  "settingId": "headline",
  "value": "Now in beta"
}
```

### resetGraphicValue

Goes back to the default: removes the setting from `values` and from `editedByHand`. A setting the graphic does not have is refused.

```json edit
{ "type": "resetGraphicValue", "graphicId": "00000000-0000-4000-8000-0000000000d1", "settingId": "headline" }
```

## How hand edits survive chat edits

- Changing a setting by hand is `setGraphicValue`. It changes `values`, marks the setting in `editedByHand`, and calls no AI.
- Before any AI change, the graphic's folder is copied to `.motionwright/history/`, so undo can restore it.
- A chat edit may rewrite a graphic's source, settings and defaults. It may never drop or alter a value named in `editedByHand`. A change that would, including one that removes the setting or changes its type or limits so that the value no longer fits, is rejected and retried, or the user is asked. A value changes or goes only if the user says so.

## Upgrading older files

There is only format 1, so there is nothing to upgrade yet. A change that an older app would read wrongly raises `formatVersion`. The app that introduces format N+1 carries a step that turns format N into N+1, working on the JSON before it is read into types. Opening an old file runs the steps in order, in memory. The file is left alone until the project is next saved, and the original is first copied to `.motionwright/history/`.

Because unknown fields are dropped on save, a new field that must not be lost also raises the number.

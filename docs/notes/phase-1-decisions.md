# Phase 1: what was decided on the way, and what was put off

The plan left some questions open. These are the answers that were chosen while building, with what each costs if it was wrong. Any of them can be changed. The numbers are those of the build log.

## What you can notice in the app

| No. | Decision | Why | What it costs |
| --- | --- | --- | --- |
| 10 | MotionWright ships without GSAP, an animation library. | Its licence limits tools like this one, and its owner can end it. | HyperFrames examples written for GSAP have to be rewritten. |
| 16 | Folders of graphics that nothing uses any more stay on the disk. | Nothing of the user's is deleted without a question. | Some disk space, until there is a clean-up. |
| 17, 39 | If a project cannot be saved, the app asks: try again, or close without saving. There is no "save a copy". Once the project is being closed, there is no way back to work. | A copy could not be whole if the drive with the graphics is gone. | A copy has to be made by hand. |
| 18, 46 | A graphic whose script fails is not exported. An export stops if Chrome's drawing part ends in the middle. | A finished video with empty pictures is worse. | Now and then a "try again" that was not needed. |
| 21, 32 | A graphic is not put where another clip is. If no track has room, it gets a new one, and one undo takes both back. | The same rule as for moving clips. | None known. |
| 23, 24, 26 | Emoji come from the computer. Long words shrink so that nothing is cut off. Letters with marks are put together before they are drawn. | Shipping emoji makes every graphic 2 MB heavier. | Emoji look different from one Windows version to another. |
| 25 | When a new graphic is ready, "redo" is empty. | Any step does that. | A redo is lost if you undo while a graphic is being made. |
| 27, 28 | Very large photos get a smaller copy for the window, and those over 250 megapixels are refused. A video can be used once its lighter copy is done. | Nothing is ever half usable. | Long videos from a phone keep you waiting. |
| 34, 56 | Closing saves the last words first, and asks if a video is being exported or files are being added. | Otherwise minutes of work go without a word. | One more question. |
| 35, 40, 47 | A busy computer gets up to 90 seconds before the app gives up on Chrome. A Chrome that never starts is not started again. | On GitHub's machines a virus scanner held good graphics up. | A Chrome that is really stuck is reported later. |
| 36 | The window can be 400 pixels high at least. | It has to fit on a small screen at 150 %. | Very low windows have to be scrolled. |
| 37 | Sounds that add up to more than the loudest are cut off. | The preview and the video sound the same that way. | It can crackle where much is loud at once. |
| 41 | A video is refused if none of its sound can be read. | It would be silent without a word. | Such a video has to be converted first. |
| 42 | An export stops after 5 seconds if the video file to be replaced is open in another program. | A player that holds it is the usual reason. | Close the player and export again. |
| 43 | What a graphic says itself is never shown, only the app's own sentences. | A graphic could make its words look like the app's. | Whoever writes a graphic by hand learns less. |
| 54 | No Mac app was built. | The requirements plan it for the beta. | Faults that only a Mac has are found later. |
| 59 | The installer does not ask for a certain version of WebView2, the part of Windows that shows the window. | WebView2 keeps itself up to date. | On a computer where it is old, the locks on graphics are untested. **To be decided before others get the app.** |
| 60 | Three small remarks on the paused picture wait for Phase 2. | Nobody sees them in normal use. | In a rare case a wrong picture stands for a third of a second. |
| 61 | A live graphic that is too late is loaded once more before it counts as stopped. | The computer may have held it up. | One that really hangs is found out about ten seconds later. |

## Safety and privacy

| No. | Decision | Why | What it costs |
| --- | --- | --- | --- |
| 9, 14 | The app keeps a small log on the computer. It holds the app's own words, never those of a graphic. | Faults can be looked into without private text. | Some faults need a run from a terminal. |
| 48, 49 | Every live graphic has an address and a process of its own. The addresses come from a fixed list, and the app refuses its own pages to them as well. | One that hangs stops no other, and none reaches your files. | Memory for each live graphic. |
| 51 | Chrome gets two switches against connections past the usual way. | The first alone was ignored without a word, and a few packets got out. | None. |
| 52 | An empty page takes the place of a graphic that hangs. | Without it, the process could go on for ever. | None known. |
| 53 | Whether Chrome's drawing part has ended is told by its number alone. | A second sign stopped good exports. | A new one with the very same number is not noticed. |
| 55 | A hostile graphic can still keep one core busy for up to 25 seconds. | There is no cheap way to prevent it. | As it says. |
| 31, 50 | A test tool under the MPL licence is used but not shipped. Nine packages came without a licence text, which was fetched from their own projects. | The notices have to be whole. | A new version of one of them stops the build until its text is there. |

## Inside

| No. | Decision |
| --- | --- |
| 1, 2, 4, 7, 8, 19, 29, 30 | Who builds what, and in which order, so that the work could go on side by side before the sync test had its result. |
| 3, 5, 6, 20, 33, 44 | How the window and the app talk to each other: copies of graphics, notes when files are ready, the newest graphic first, and when a problem is over. |
| 11, 12, 13 | A graphic's clock stands at the time of the frame, and CSS transitions are reported as a problem. An engine says whether all its programs stopped. Chrome is the version that HyperFrames names. |
| 15, 38 | Closing waits for programs that are just starting. Changes are made in strict order, and nothing overtakes a slow one. |
| 22 | The fonts are in the app once, and the work folder is emptied at each start. |
| 45, 58 | Tests that could fail by chance on a slow machine stay strict, as a weaker one could hide a fault. It costs a red run now and then. |
| 57 | Which remarks of the last review were mended at once. The others are below. |

## Put off

Nothing here loses work in normal use.

### You might notice

- An import can only be stopped by leaving the project.
- After a crash during an export, a file that ends in `.part` stays until the next export.
- A list of recent projects that cannot be read counts as empty and is written anew. The projects themselves stay.
- A clip that was slowed down against its neighbour and then set back to 100 % is half as long, with a gap behind it.
- "The end is cut off by the next clip" is forgotten when the project is closed, and is not shown on the second half if the clip is split afterwards.
- The estimate of the room that an export needs is too low for grainy film. A JPEG that is cut off half way is added without a word.
- The store of finished graphics is never emptied.
- An FFmpeg that hangs during an export is not noticed, and a cancel has to wait for a slow disk.
- While playing on a busy computer, a click elsewhere can leave the old picture under the new sound for up to a second.
- A line of text can move by up to half a pixel when its finished picture comes.
- When four live graphics change to four others at once, two are missing for about half a second.
- Footage is gone for 15 to 35 thousandths of a second when its file gets a new address.
- Starting the app again within a fifth of a second after closing it does nothing. The same goes for a second start while "could not open its window" is on the screen.
- "Already open in another window" can come up right after closing without saving, if the disk is slow.
- A live graphic that is held up twice within five minutes stops until it is changed or its finished picture is there.
- The same graphic in two clips goes and comes back as one. If only one of them never finishes drawing, the other is stopped with it. If the clip that hangs is deleted while it is being taken away, the other can wait for its finished picture.
- When a live graphic is loaded, its first frame can be seen for one refresh of the screen before the right one, above all if a picture in it comes late.
- A live graphic loads itself again, up to four times in two seconds, if one of MotionWright's own files in it does not come. If its first page itself does not come, nothing notices for up to 100 seconds. Once it has said that the computer is too busy, it is not tried again until it changes or its finished picture is there.
- A live graphic that tells of a problem before it is ready, and then hangs, is not stopped. It can keep part of the processor busy until it leaves the preview.
- If a project cannot be saved and is closed without saving, opening it again at once can be refused for a second or two, with the words "already open in another window". The last save has not ended yet then. Nothing is lost.
- If the project's drive hangs, closing without saving waits for it. If neither a new project nor the old one can be opened, the window does not say so.
- Notes about a project's faults are there only while it is open.
- On Linux an FFmpeg can stay behind if the app is ended by force. The app's own window on Linux showed no live graphics. Linux is not a goal of Phase 1.

### For Phase 2, when a model writes graphics

- A graphic can use up memory: an endless loop over the page's address took 5 GB in under half a minute, and one with ten workers 3.1 GB.
- Dates, random numbers, workers and frames inside a graphic do not follow the clock of the frame. A loop that waits for the time to pass never ends.
- Files of 75 MB and more in a graphic break the connection to Chrome.
- The preview misses scripts that a graphic writes into its own page, and faults in its own frames. The export finds them.
- A graphic that always ends Chrome's drawing part says "Try again" each time. A driver that starts again without the process ending is not noticed. Two drawing processes at the first look could stop a good export.
- A cheaper way to keep the last picture of footage is in `for-phase-2.md`.
- The three remarks on the paused picture: its test would pass with a cure that does nothing, a jump during the cure can hold an old picture, and a comment gives a wrong reason.

### Only in the code and the tests

- Describing a graphic and getting its preview ready cannot be cancelled.
- Some unused code of others is in the HyperFrames bundle.
- Two comments in `process_group.rs` leave a case out, and there is no test for stopping the helper on purpose. Old versions of the downloads are deleted a little before "Ready" is told.
- `journal.rs` should prefer the exact name of a file.
- Reading a part of a file, and reading WAV, are each written twice.
- A fault that a graphic reports more than a quarter of a second after its last frame stops a still, but not a long export.
- A link in the place of the cache folder is not handled in the export.
- The limit of six live graphics counts graphics, not pages. While all change there may be twelve for a moment.
- A jump of the computer's clock on Windows can give a stuck graphic a second more. A sound that never answers is silent for two seconds, and a stop of more than five seconds counts as sleep. At ten times the speed the picture is 1.6 frames behind.
- The notices need one more entry before the app loads a part of itself later on, and four rare ways of adding a file are not noticed.
- On GitHub's Windows a paused picture at frame 0 did not come within a minute, once. The likely cause was found and mended: a live graphic that was held up for five seconds was given up for good. That it was the cause is not proved. About 88,000 more steps, half of them on a busy machine, showed none.
- Seen once, cause unknown: one of 144 photographs with layers ten frames apart; "only the last of many quick steps counts" red once in about 1,400 tries; sound 65 thousandths of a second late on a very slow computer.

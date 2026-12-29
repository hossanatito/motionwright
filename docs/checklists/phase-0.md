# Phase 0: checks on your PC

Two small apps to try. About 25 minutes, most of it waiting.

- **MotionWright** is the empty app. It proves that an installer made by GitHub works on your PC.
- **MotionWright Sync Test** is a throwaway. It finds out whether graphics, video and sound stay together in this kind of window. Your PC's answer decides how the editor's preview is built.

Your PC needs nothing installed first. You need to be signed in to GitHub to download.

## 1. Download

The links to use are in the message that came with this checklist. If you need to find them yourself:

1. Open the repository on GitHub and press **Actions**.
2. On the left, press **Windows app**, then the newest run with a green tick. At the bottom, under **Artifacts**, press **MotionWright-Windows-installer**.
3. Do the same with **Sync test** and **MotionWright-Sync-Test-installer**.

Each download is a zip file. Right-click it and choose **Extract All**. If a name ends in `CHECKS-FAILED`, do not use it.

## 2. Install MotionWright

1. Double-click the file whose name ends in `-setup.exe`.
2. Windows will probably show a blue box, **Windows protected your PC**. That is expected: the installer is not signed yet, which comes just before release. Press **More info**, then **Run anyway**. Do this only for files you downloaded from your own repository.
3. Follow the steps and leave everything as it is. It should not ask for an administrator's password.

## 3. Check MotionWright

- [ ] A window opens and says **MotionWright is ready**. Before that it may say **Getting MotionWright ready…**, for 10 seconds or so the first time, or too briefly to see.
- [ ] No black window with text appears, not even for a moment.
- [ ] Close it and open it again from the Start menu. It says it is ready again.

If it says **MotionWright couldn't start its video engine**, press **Try again** once. If that does not help, send a screenshot.

## 4. Run the sync test

1. Install it the same way and open it.
2. Close other programs, plug in a laptop, and turn the sound on.
3. Press **Start the test**. It takes a little over three minutes. You see the same one-minute video twice and hear a click every second. At the end the video jumps about for some seconds without sound; that is meant to happen.
4. Leave the window alone until the result appears: do not move it, make it smaller or put another window over it.

While it plays, please notice:

- [ ] Do you hear a steady click, in time with the picture? The test cannot hear your speakers, so only you can tell.
- [ ] Does anything stutter or flicker?

## 5. Send the result

1. Press **Copy result** and paste it in the chat. Do this before the next step, because a new run replaces it.
2. Press **Run it again** and send that result too, until you have three. That shows whether a problem is steady or was only one hiccup.

At the top you will see one of these:

| It says | It means |
| --- | --- |
| **Passed** | Everything stayed together. The plan stands as it is |
| **Passed with rendered graphics only** | Also fine. The editor will play ready-made versions of the graphics |
| **Did not pass** | Something fell behind. Send it anyway; one hiccup in a minute is enough to cause this |
| **This run does not count** | Something disturbed the test. The screen says what, and what to do before you run it again |

The result holds the measurements, the date and time, and a description of your PC: processor, graphics chip, memory, screen, Windows version, whether it is plugged in and whether the sound is muted. It holds no name and no file of yours. Add whether you heard the clicks in time, and anything else you noticed.

## 6. If the video froze: find the cause

Only when the video stopped while the rest went on. It takes about 17 minutes and needs nobody.

1. Plug the laptop in, leave it open, and close other programs. The sound may be off.
2. Open the sync test and press **Find the cause**. It plays the same minute 15 times, in three different ways. It says which run it is at and how many minutes are left.
3. Leave the laptop alone until the result appears. The window changes places with a second one now and then, and a run that freezes ends early; both are meant to happen. The screen stays on by itself.
4. Press **Copy result** once and paste it in the chat. It holds all the runs.
5. One time may not be enough. If the result says **please run it once more**, do that when it suits you and send that result too.

If you have to stop, close the window. The finished runs are on your desktop, in **MotionWright freeze result**. Send that file instead.

## 7. Remove them

- **Windows 11:** **Settings → Apps → Installed apps**, find each name, press the three dots, then **Uninstall**.
- **Windows 10:** **Settings → Apps → Apps & features**, press each name, then **Uninstall**.

You can keep MotionWright: a later build installs over it.

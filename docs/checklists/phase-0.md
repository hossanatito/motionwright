# Phase 0: checks on your PC

Two small apps to try. About 15 minutes, most of it waiting.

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
3. Follow the steps. It should not ask for an administrator's password.

## 3. Check MotionWright

- [ ] A window opens and says **Getting MotionWright ready…**, then **MotionWright is ready**. The first start can take 10 seconds or so.
- [ ] No black window with text appears, not even for a moment.
- [ ] Close it and open it again from the Start menu. It says it is ready again.

If it says **MotionWright couldn't start its video engine**, press **Try again** once. If that does not help, send a screenshot.

## 4. Run the sync test

1. Install it the same way and open it.
2. Close other programs, plug in a laptop, and turn the sound on.
3. Press **Start the test**. It takes about three minutes. You see the same one-minute video twice and hear a click every second.
4. Leave the window alone until the result appears: do not move it, make it smaller or put another window over it.

While it plays, please notice:

- [ ] Do the clicks sound even?
- [ ] Does anything stutter or flicker?

## 5. Send the result

Press **Copy result** and paste it in the chat. It holds the measurements and a description of your PC: processor, graphics chip, memory, screen refresh rate and Windows version. It holds no files or names. Add anything you noticed.

A result that is not a pass is still useful. It changes how the preview is built, and is much cheaper to learn now.

## 6. Remove them

**Settings → Apps → Installed apps**, find each name, press the three dots, then **Uninstall**. You can keep MotionWright: a later build installs over it.

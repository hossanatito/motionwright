//! What an export does when it is cancelled, or when something is in its way.

mod common;

use std::fs;
#[cfg(unix)]
use std::path::Path;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use common::*;
use mw_export::{ExportError, Progress};
use mw_project::*;
use serde_json::json;
use tokio_util::sync::CancellationToken;

const RATE: FrameRate = FrameRate { num: 30, den: 1 };
const X264: &str = "-c:v libx264 -preset ultrafast -crf 10";
const LIMIT: Duration = Duration::from_secs(7);

/// A film that takes a while: it has a sound, a graphic and enough picture to be caught in it.
fn long_film() -> Film {
    let mut film = Film::new();
    let size = &mut film.document.project.sizes[0];
    (size.width, size.height) = (640, 360);
    let source = film.numbered("a.mp4", 30, RATE, X264);
    let sound = film.file("a.wav", MediaKind::Audio, |to| {
        write_wav(to, &vec![1000; 48_000]);
    });
    film.document.project.media.last_mut().unwrap().has_audio = true;
    let title = film.drawn(json!({ "kind": "number", "band": 2 }), 10);
    let clips = (0..20).map(|n| clip(source, n * 30, 30));
    film.track(TrackKind::Footage, clips.collect());
    film.track(TrackKind::Graphics, vec![clip(title, 0, 30)]);
    film.track(TrackKind::Sound, vec![clip(sound, 0, 30)]);
    film
}

/// Only what is worth keeping may be there: whole graphics.
#[track_caller]
fn assert_clean(film: &mut Film, saved: &[&str]) {
    let left = film.leftovers();
    let mut own = Vec::from_iter(left.iter().filter_map(|name| name.strip_prefix("saved/")));
    own.sort_unstable();
    assert_eq!(own, saved, "{left:?}");
    let cache = left
        .iter()
        .filter_map(|n| n.strip_prefix(".motionwright/cache/export/"));
    for name in cache {
        let is_whole = name.len() == 69 && name.ends_with(".mov");
        assert!(is_whole, "{left:?}");
    }
}

fn is_running(process: u32) -> bool {
    let found = if cfg!(windows) {
        let filter = format!("PID eq {process}");
        std::process::Command::new("tasklist")
            .args(["/NH", "/FI", &filter])
            .output()
    } else {
        std::process::Command::new("ps")
            .args(["-o", "stat=,pid=", "-p", &process.to_string()])
            .output()
    };
    let found = String::from_utf8(found.unwrap().stdout).unwrap();
    found.contains(&process.to_string()) && !found.trim_start().starts_with('Z')
}

/// Whether an export has come to where it is to be cancelled.
type Stage = fn(Progress) -> bool;

/// Finds out for how long the computer stood still, as during a virus scan. It writes a small file
/// again and again, which takes next to no time otherwise.
struct Stalls {
    since: Instant,
    lost: std::sync::mpsc::Receiver<Duration>,
    is_over: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl Stalls {
    fn watch() -> Stalls {
        let (tell, lost) = std::sync::mpsc::channel();
        let is_over = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop = is_over.clone();
        std::thread::spawn(move || {
            let mut lost = Duration::ZERO;
            while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                let begun = Instant::now();
                let file = tempfile::NamedTempFile::new().unwrap();
                fs::write(file.path(), "a few words").unwrap();
                fs::File::options()
                    .write(true)
                    .open(file.path())
                    .and_then(|file| file.sync_all())
                    .unwrap();
                drop(file);
                std::thread::sleep(Duration::from_millis(20));
                lost += begun.elapsed().saturating_sub(Duration::from_millis(200));
            }
            let _ = tell.send(lost);
        });
        Stalls {
            since: Instant::now(),
            lost,
            is_over,
        }
    }

    /// The time since it began to watch, without that in which nothing moved.
    fn elapsed(self) -> Duration {
        let all = self.since.elapsed();
        self.is_over
            .store(true, std::sync::atomic::Ordering::Relaxed);
        all.saturating_sub(self.lost.recv().unwrap())
    }
}

/// Cancels when `at` says so, and gives back how long the answer took.
async fn cancelled(film: &mut Film, helper: &mw_runtime::Helper, at: Stage) -> Duration {
    let cancel = CancellationToken::new();
    let mut asked = None;
    let answer = film
        .export_as(1, helper, cancel.clone(), |now| {
            if asked.is_none() && at(now) {
                asked = Some(Stalls::watch());
                cancel.cancel();
            }
        })
        .await;
    let asked = asked.expect("it should come to that stage");
    assert!(matches!(answer, Err(ExportError::Cancelled)), "{answer:?}");
    asked.elapsed()
}

#[tokio::test]
async fn a_cancel_at_any_stage_leaves_nothing() {
    let mut film = long_film();
    let helper = helper(&[]).await;
    // Somebody's earlier film has the name. It has to stay as it is.
    let target = film.target();
    fs::write(&target, "an earlier film").unwrap();
    let stages: [(&str, Stage); 6] = [
        ("the beginning", |now| now == Progress::Rendering(0.0)),
        ("a rendered graphic", |now| now == Progress::Rendering(1.0)),
        ("the sound", |now| now == Progress::Combining(0.0)),
        (
            "the picture",
            |now| matches!(now, Progress::Combining(share) if share > 0.05),
        ),
        (
            "late in the picture",
            |now| matches!(now, Progress::Combining(share) if share > 0.5),
        ),
        (
            "the joining",
            |now| matches!(now, Progress::Combining(share) if share >= 0.97),
        ),
    ];
    for (stage, at) in stages {
        let took = cancelled(&mut film, &helper, at).await;
        assert!(took < LIMIT, "{stage}: {took:?}");
        assert_clean(&mut film, &["My film.mp4"]);
        assert_eq!(fs::read(&target).unwrap(), b"an earlier film", "{stage}");
    }
    // The same can be exported afterwards.
    let cancel = CancellationToken::new();
    film.export_as(1, &helper, cancel, |_| {}).await.unwrap();
    assert_clean(&mut film, &["My film.mp4"]);
    assert_eq!(Pictures::of(&target).count(), 600);
}

#[tokio::test]
async fn a_cancelled_render_has_ended() {
    // The first stops when it is asked to. The second does not, and has to be ended.
    for (kind, stays) in [("waits", true), ("stuck", false)] {
        let mut film = Film::new();
        let graphic = film.drawn(json!({ "kind": kind }), 30);
        film.track(TrackKind::Graphics, vec![clip(graphic, 0, 30)]);
        let folder = film.folder();
        let child = folder.join("child");
        let helper = helper(&[("CHILD", &child)]).await;
        let started = |now: Progress| matches!(now, Progress::Rendering(share) if share > 0.0);
        let took = cancelled(&mut film, &helper, started).await;
        assert!(took < LIMIT, "{kind}: {took:?}");
        assert_clean(&mut film, &[]);
        let child = fs::read_to_string(&child).unwrap().parse().unwrap();
        assert!(!is_running(child), "{kind}");
        assert_eq!(!helper.has_stopped(), stays, "{kind}");
    }
}

#[tokio::test]
async fn an_export_that_is_dropped_leaves_nothing() {
    let mut film = long_film();
    let helper = helper(&[]).await;
    let (tell, mut told) = tokio::sync::mpsc::unbounded_channel();
    let export = film.export_as(1, &helper, CancellationToken::new(), move |now| {
        let _ = tell.send(now);
    });
    let is_drawing = async {
        while let Some(now) = told.recv().await {
            if matches!(now, Progress::Combining(share) if share > 0.1) {
                return;
            }
        }
        panic!("it should come to the picture");
    };
    tokio::select! {
        done = export => panic!("{done:?}"),
        () = is_drawing => {}
    }
    // What Windows could not delete at once goes with the next export.
    let mut film = film;
    if cfg!(windows) {
        film.document.project.tracks.truncate(1);
        film.document.project.tracks[0].clips.truncate(1);
        let made = film.export_with(&helper).await.unwrap();
        fs::remove_file(made).unwrap();
    }
    assert_clean(&mut film, &[]);
}

/// As after a power cut.
#[tokio::test]
async fn leftovers_of_a_crash_are_cleared_the_next_time() {
    let mut film = Film::new();
    let source = film.numbered("a.mp4", 5, RATE, X264);
    film.track(TrackKind::Footage, vec![clip(source, 0, 5)]);
    let folder = film.folder();
    let elsewhere = tempfile::tempdir().unwrap();
    let id = uuid::Uuid::new_v4().simple().to_string();
    let part = elsewhere.path().join(format!("~motionwright-{id}.part"));
    let foreign = elsewhere.path().join("~motionwright-mine.part");
    fs::write(&part, "half a film").unwrap();
    fs::write(&foreign, "not ours").unwrap();
    let cache = folder.join(".motionwright/cache/export");
    let work = cache.join(format!("work-{id}"));
    fs::create_dir_all(work.join("deep")).unwrap();
    fs::write(work.join("deep/0.mp4"), "half a film").unwrap();
    fs::write(work.join("unfinished.txt"), part.to_str().unwrap()).unwrap();

    let helper = helper(&[]).await;
    film.export_with(&helper).await.unwrap();
    assert_clean(&mut film, &["My film.mp4"]);
    assert!(!part.exists() && foreign.exists());
}

#[tokio::test]
async fn what_cannot_be_exported_is_said_in_plain_words() {
    let helper = helper(&[]).await;
    let mut film = Film::new();
    let source = film.numbered("holiday.mp4", 5, RATE, X264);
    let refusal = async |film: &mut Film, scale| {
        let cancel = CancellationToken::new();
        let answer = film.export_as(scale, &helper, cancel, |_| {}).await;
        assert_clean(film, &[]);
        answer.unwrap_err().to_string()
    };
    assert_eq!(
        refusal(&mut film, 1).await,
        "There is nothing to export yet. Put something on the timeline first."
    );
    film.track(TrackKind::Footage, vec![clip(source, 0, 5)]);
    for scale in [0, 3, 4] {
        let said = refusal(&mut film, scale).await;
        assert_eq!(said, "This size cannot be exported.");
    }

    let broken = film.drawn(json!({ "kind": "broken" }), 5);
    film.track(TrackKind::Graphics, vec![clip(broken, 0, 5)]);
    assert_eq!(
        refusal(&mut film, 1).await,
        "The graphic “Title” could not be rendered. The headline has no room."
    );
    film.document.project.tracks.pop();

    let file = film.folder().join("media/holiday.mp4");
    fs::write(&file, "no video at all").unwrap();
    assert_eq!(
        refusal(&mut film, 1).await,
        "“holiday.mp4” could not be used. MotionWright cannot read this kind of file."
    );
    fs::remove_file(&file).unwrap();
    assert_eq!(
        refusal(&mut film, 1).await,
        "“holiday.mp4” is not in the project's folder any more. Put it back, or remove its clips."
    );
}

#[tokio::test]
async fn the_mp4_goes_only_where_it_can_be() {
    let mut film = Film::new();
    let source = film.numbered("a.mp4", 5, RATE, X264);
    film.track(TrackKind::Footage, vec![clip(source, 0, 5)]);
    let folder = film.folder();
    fs::create_dir(folder.join("a folder")).unwrap();
    let helper = helper(&[]).await;
    let protected = folder.join("saved/protected.mp4");
    fs::write(&protected, "an earlier film").unwrap();
    protect(&protected, true);
    let mut refusal = async |to: PathBuf| {
        let mut places = film.places();
        places.to = to;
        let plan = mw_export::plan(&film.document, 1);
        let tools = tools();
        let cancel = CancellationToken::new();
        // It is found out before any work is done.
        let told = |now| panic!("{now:?}");
        let export = mw_export::export(plan, places, &tools, &helper, cancel, told);
        export.await.unwrap_err().to_string()
    };
    let own = "MotionWright keeps its own files in that folder. Choose a place outside the \
               project's folder.";
    let mut cases = vec![
        (folder.join("media/new.mp4"), own),
        (folder.join("media/a.mp4"), own),
        (folder.join("not there/new.mp4"), GONE),
        (
            folder.join("a folder"),
            "“a folder” is a folder. Choose another name for the video.",
        ),
        (protected.clone(), PROTECTED),
    ];
    if cfg!(target_os = "linux") {
        // Nobody can make a file here, not even the administrator.
        let place = PathBuf::from("/sys/new.mp4");
        cases.push((
            place,
            "You are not allowed to save in that folder. Choose another place for the video.",
        ));
    }
    for (to, expected) in cases {
        assert_eq!(refusal(to.clone()).await, expected, "{}", to.display());
    }
    assert_eq!(fs::read(&protected).unwrap(), b"an earlier film");
    protect(&protected, false);
    assert_clean(&mut film, &["protected.mp4"]);
}

const GONE: &str = "The folder you are saving to is not there any more. If it is on a stick or on \
                    the network, connect it again, or choose another place.";
const PROTECTED: &str = "“protected.mp4” is write-protected. Take the protection off, or choose \
                         another name.";

fn protect(file: &std::path::Path, is_protected: bool) {
    let mut permissions = fs::metadata(file).unwrap().permissions();
    #[allow(
        clippy::permissions_set_readonly_false,
        reason = "it is deleted after the test"
    )]
    permissions.set_readonly(is_protected);
    fs::set_permissions(file, permissions).unwrap();
}

/// As when a stick is pulled out, or when somebody protects the file meanwhile.
#[tokio::test]
async fn a_place_that_changes_during_the_export_is_told_as_it_is() {
    let helper = helper(&[]).await;
    for (expected, late) in [(GONE, false), (GONE, true), (PROTECTED, true)] {
        let mut film = long_film();
        film.document.project.tracks[0].clips.truncate(4);
        let elsewhere = tempfile::tempdir().unwrap();
        let place = elsewhere.path().join("place");
        fs::create_dir(&place).unwrap();
        let mut places = film.places();
        places.to = place.join("protected.mp4");
        fs::write(&places.to, "an earlier film").unwrap();
        let to = places.to.clone();
        let plan = mw_export::plan(&film.document, 1);
        let (tools, cancel) = (tools(), CancellationToken::new());
        let mut is_done = false;
        let export = mw_export::export(plan, places, &tools, &helper, cancel, |now| {
            let is_time = match now {
                Progress::Rendering(_) => !late,
                Progress::Combining(share) => share > 0.1,
            };
            if is_time && !is_done {
                is_done = true;
                match expected {
                    GONE => fs::remove_dir_all(&place).unwrap(),
                    _ => protect(&to, true),
                }
            }
        });
        let error = export.await.unwrap_err();
        assert_eq!(error.to_string(), expected);
        assert!(!error.for_log().contains("protected.mp4"));
        if expected == PROTECTED {
            assert_eq!(fs::read(&to).unwrap(), b"an earlier film");
            protect(&to, false);
            assert_eq!(fs::read_dir(&place).unwrap().count(), 1);
        }
        assert_clean(&mut film, &[]);
    }
}

/// Windows does not let a file be replaced while a player has it open.
#[cfg(windows)]
#[tokio::test]
async fn a_file_that_is_open_in_a_player_is_named_and_left_alone() {
    use std::os::windows::fs::OpenOptionsExt;

    let mut film = long_film();
    let target = film.target();
    fs::write(&target, "an earlier film").unwrap();
    let helper = helper(&[]).await;
    let play = || {
        // Others may read along, as players allow.
        let mut options = fs::OpenOptions::new();
        options.read(true).share_mode(1).open(&target).unwrap()
    };
    let expected = "“My film.mp4” is in use by another program, such as a video player. Close it \
                    there, and export again.";

    // It is open from the start, which is told before any work is done.
    let playing = play();
    let mut told = 0;
    let cancel = CancellationToken::new();
    let error = film
        .export_as(1, &helper, cancel, |_| told += 1)
        .await
        .unwrap_err();
    assert_eq!((error.to_string().as_str(), told), (expected, 0));
    drop(playing);

    // It is opened during the export.
    let mut playing = None;
    let cancel = CancellationToken::new();
    let error = film
        .export_as(1, &helper, cancel, |now| {
            if matches!(now, Progress::Combining(_)) {
                playing.get_or_insert_with(&play);
            }
        })
        .await
        .unwrap_err();
    assert_eq!(error.to_string(), expected);
    drop(playing);
    assert_eq!(fs::read(&target).unwrap(), b"an earlier film");
    assert_clean(&mut film, &["My film.mp4"]);
}

/// A program that does something of its own once it is asked to write a file whose name has this in
/// it. Anything else is left to FFmpeg.
#[cfg(unix)]
fn ffmpeg_that(folder: &Path, name: &str, does: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;

    let program = folder.join(format!("not-quite-ffmpeg{name}"));
    let script = format!(
        "#!/bin/sh\nfor last; do :; done\ncase \"$last\" in *{name}*)\n{does};;\nesac\n\
         exec \"{}\" \"$@\"\n",
        tools().ffmpeg.display()
    );
    fs::write(&program, script).unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o755)).unwrap();
    program
}

/// Says what FFmpeg says when the disk is full.
#[cfg(unix)]
const FULL: &str = "echo half > \"${last#file:}\"\n\
                    echo \"Error writing trailer of $last: No space left on device\" >&2; exit 228";

/// What went wrong is not known, so nothing is said of damaged files.
#[cfg(unix)]
#[tokio::test]
async fn an_ffmpeg_that_was_killed_is_not_blamed_on_the_files() {
    let mut film = Film::new();
    let source = film.numbered("a.mp4", 40, RATE, X264);
    film.track(TrackKind::Footage, vec![clip(source, 0, 40)]);
    let programs = tempfile::tempdir().unwrap();
    let helper = helper(&[]).await;
    for name in ["0.mp4", ".part"] {
        let mut tools = tools();
        tools.ffmpeg = ffmpeg_that(programs.path(), name, "kill -9 $$");
        let plan = mw_export::plan(&film.document, 1);
        let cancel = CancellationToken::new();
        let export = mw_export::export(plan, film.places(), &tools, &helper, cancel, |_| {});
        let error = export.await.unwrap_err();
        assert_eq!(
            error.to_string(),
            "The video could not be put together. Try to export it again."
        );
        assert_clean(&mut film, &[]);
    }
}

/// The user can delete a file while it is being exported.
#[tokio::test]
async fn a_file_that_goes_away_during_the_export_is_named() {
    let mut film = Film::new();
    let first = film.numbered("a.mp4", 40, RATE, X264);
    let second = film.numbered("b.mp4", 40, RATE, X264);
    let clips = (0..12).map(|n| clip(first, n * 5, 5));
    let mut clips = Vec::from_iter(clips);
    clips.push(clip(second, 60, 40));
    film.track(TrackKind::Footage, clips);
    let file = film.folder().join("media/b.mp4");
    let helper = helper(&[]).await;
    let cancel = CancellationToken::new();
    let error = film.export_as(1, &helper, cancel, |now| {
        if now == Progress::Combining(0.0) {
            fs::remove_file(&file).unwrap();
        }
    });
    let error = error.await.unwrap_err();
    assert!(
        matches!(&error, ExportError::FileMissing { name } if name == "b.mp4"),
        "{error:?}"
    );
    assert_clean(&mut film, &[]);
}

/// Graphics can take minutes, so the user hears of it before them.
#[tokio::test]
async fn a_sound_that_breaks_off_is_named_before_graphics_are_rendered() {
    let mut film = Film::new();
    let log = film.folder().join("renders");
    let helper = helper(&[("RENDERS", &log)]).await;
    let title = film.drawn(json!({ "kind": "number" }), 30);
    let song = film.file("song.wav", MediaKind::Audio, |to| {
        write_wav(to, &vec![1000; 192_000]);
    });
    let item = &mut film.document.project.media[0];
    (item.length, item.has_audio) = (Some(120), true);
    let file = film.folder().join("media/song.wav");
    let bytes = fs::read(&file).unwrap();
    fs::write(&file, &bytes[..bytes.len() * 2 / 5]).unwrap();
    film.track(TrackKind::Graphics, vec![clip(title, 0, 30)]);
    // At this speed, 30 frames take 90 of the sound.
    let fast = Clip {
        speed_percent: 300,
        ..clip(song, 0, 30)
    };
    film.track(TrackKind::Sound, vec![fast]);
    let error = film.export_with(&helper).await.unwrap_err();
    assert!(matches!(error, ExportError::FileCut { .. }), "{error:?}");
    assert!(!log.exists(), "a graphic was rendered");

    // What is left of it is enough here.
    film.document.project.tracks.pop();
    film.track(TrackKind::Sound, vec![clip(song, 0, 30)]);
    film.export_with(&helper).await.unwrap();
    assert!(log.exists());
}

/// Rendering takes long enough for a file to be changed after it was looked at.
#[tokio::test]
async fn a_sound_that_gets_shorter_while_graphics_are_rendered_is_named() {
    let helper = helper(&[]).await;
    for (is_replaced, speed_percent, length, is_enough) in [
        (false, 100, 90, false),
        (true, 100, 90, false),
        (false, 300, 30, false),
        (true, 300, 30, false),
        // What is left of it is enough here.
        (false, 100, 30, true),
        (true, 300, 10, true),
    ] {
        let mut film = Film::new();
        let song = film.file("song.wav", MediaKind::Audio, |to| {
            write_wav(to, &vec![1000; 192_000]);
        });
        let item = &mut film.document.project.media[0];
        (item.length, item.has_audio) = (Some(120), true);
        let file = film.folder().join("media/song.wav");
        let title = film.drawn(json!({ "kind": "number" }), length);
        film.track(TrackKind::Graphics, vec![clip(title, 0, length)]);
        let part = Clip {
            speed_percent,
            ..clip(song, 0, length)
        };
        film.track(TrackKind::Sound, vec![part]);
        let done = film.export_as(1, &helper, CancellationToken::new(), |now| {
            if now != Progress::Combining(0.0) {
                return;
            }
            if is_replaced {
                write_wav(&file, &vec![2000; 76_800]);
            } else {
                let bytes = fs::read(&file).unwrap();
                fs::write(&file, &bytes[..bytes.len() * 2 / 5]).unwrap();
            }
        });
        let about = format!("{is_replaced} {speed_percent} {length}");
        match done.await {
            Ok(_) => assert!(is_enough, "nobody noticed: {about}"),
            Err(ExportError::FileCut { name }) if !is_enough => {
                assert_eq!(name, "song.wav");
                assert_clean(&mut film, &[]);
            }
            Err(error) => panic!("{about}: {error:?}"),
        }
    }
}

/// Some sounds do not tell how long they are, and FFprobe guesses. The import has counted.
#[tokio::test]
async fn a_whole_sound_of_a_guessed_length_is_used_to_its_end() {
    let helper = helper(&[]).await;
    let folder = tempfile::tempdir().unwrap();
    let plain = folder.path().join("plain.wav");
    // A second of noise and three of silence, by turns, so that a guess is far too short.
    let noise = (0..40 * 48_000_u32).map(|n| match n / 48_000 % 4 {
        0 => (n.wrapping_mul(2_654_435_761) >> 17) as i16 / 2,
        _ => 0,
    });
    write_wav(&plain, &noise.collect::<Vec<_>>());
    for (name, output) in [
        ("song.aac", "-c:a aac -b:a 128k"),
        ("song.mp3", "-c:a libmp3lame -q:a 4 -write_xing 0"),
    ] {
        let file = folder.path().join(name);
        ffmpeg(&[&plain], output, &file);
        let mut film = Film::new();
        let song = film.import(&file).await;
        let all = film.document.project.media[0].length.unwrap();
        assert!(all >= 1200, "{name}: {all}");
        let told = asked(&file, "a", "format=duration")["duration"].clone();
        let told: f64 = told.parse().unwrap();
        assert!(told < 35.0, "the guess for {name} is good: {told}");
        // The whole of it, its end alone, and its end at another speed.
        for (trim_start, length, speed_percent) in
            [(0, all, 100), (all - 5, 5, 100), (all - 300, 30, 1000)]
        {
            let part = Clip {
                trim_start,
                speed_percent,
                ..clip(song, 0, length)
            };
            film.document.project.tracks.clear();
            film.track(TrackKind::Sound, vec![part]);
            film.export_with(&helper).await.unwrap();
        }
        // A part of it is still noticed.
        let kept = film.folder().join(&film.document.project.media[0].file);
        let bytes = fs::read(&kept).unwrap();
        fs::write(&kept, &bytes[..bytes.len() * 2 / 5]).unwrap();
        film.document.project.tracks.clear();
        film.track(TrackKind::Sound, vec![clip(song, 0, all)]);
        let error = film.export_with(&helper).await.unwrap_err();
        assert!(matches!(error, ExportError::FileCut { .. }), "{error:?}");
    }
}

/// The sound of a file takes room, which is looked for before it is made.
#[tokio::test]
async fn too_little_room_for_a_sound_is_told_with_numbers() {
    let mut film = Film::new();
    let sound = film.file("a.wav", MediaKind::Audio, |to| {
        write_wav(to, &vec![1000; 48_000 * 60]);
    });
    film.document.project.media[0].has_audio = true;
    film.track(TrackKind::Sound, vec![clip(sound, 0, 40)]);
    let folder = film.folder();
    mw_media::pretend_free_space(&folder, Some(1024 * 1024));
    let failed = film.export_with(&helper(&[]).await).await;
    mw_media::pretend_free_space(&folder, None);
    let error = failed.unwrap_err();
    let told = error.to_string();
    let begins =
        "The sound of “a.wav” could not be prepared. There is not enough room on the disk.";
    assert!(told.starts_with(begins), "{told}");
    assert!(told.ends_with("and 1 MB is free."), "{told}");
    assert!(!error.for_log().contains("a.wav"));
    assert_clean(&mut film, &[]);
}

#[cfg(unix)]
#[tokio::test]
async fn a_full_disk_is_told_apart_and_leaves_nothing() {
    let mut film = Film::new();
    let source = film.numbered("a.mp4", 40, RATE, X264);
    film.track(TrackKind::Footage, vec![clip(source, 0, 40)]);
    let target = film.target();
    fs::write(&target, "an earlier film").unwrap();
    let programs = tempfile::tempdir().unwrap();
    let helper = helper(&[]).await;
    for (name, expected) in [
        ("0.mp4", "The disk that holds the project is full."),
        (".part", "The disk you are saving to is full."),
    ] {
        let mut tools = tools();
        tools.ffmpeg = ffmpeg_that(programs.path(), name, FULL);
        let plan = mw_export::plan(&film.document, 1);
        let cancel = CancellationToken::new();
        let export = mw_export::export(plan, film.places(), &tools, &helper, cancel, |_| {});
        let error = export.await.unwrap_err();
        assert!(error.to_string().starts_with(expected), "{error}");
        assert_clean(&mut film, &["My film.mp4"]);
        assert_eq!(fs::read(&target).unwrap(), b"an earlier film");
    }
}

/// Two exports, of which one would clear away what the other is working on, are refused by the
/// app. What is there before is replaced by the finished file only.
#[tokio::test]
async fn an_earlier_file_is_there_until_the_new_one_is_whole() {
    let mut film = long_film();
    film.document.project.tracks[0].clips.truncate(4);
    let target = film.target();
    fs::write(&target, "an earlier film").unwrap();
    let helper = helper(&[]).await;
    let mut seen = 0;
    let path = target.clone();
    let cancel = CancellationToken::new();
    let made = film
        .export_as(1, &helper, cancel, |now| {
            if now != Progress::Combining(1.0) {
                assert_eq!(fs::read(&path).unwrap(), b"an earlier film");
                seen += 1;
            }
        })
        .await
        .unwrap();
    assert!(seen > 2);
    assert_eq!(Pictures::of(&made).count(), 120);
}

/// Files that were only half copied. Each says of itself that it is whole, or did so when it was
/// brought into the project.
#[tokio::test]
async fn a_file_that_breaks_off_is_named_where_a_clip_needs_the_rest() {
    let helper = helper(&[]).await;
    let front = format!("{X264} -movflags +faststart");
    let mut sounds = 0;
    for (name, output) in [
        ("a.mp4", front.as_str()),
        ("b.mkv", X264),
        ("c.ts", X264),
        ("d.wav", ""),
        ("e.m4a", "-c:a aac -b:a 256k -movflags +faststart"),
        ("f.flac", ""),
        ("g.mp3", "-c:a libmp3lame -b:a 192k"),
    ] {
        let mut film = Film::new();
        let is_sound = !output.contains("264");
        let source = if is_sound {
            sounds += 1;
            film.file(name, MediaKind::Audio, |to| {
                let plain = to.with_file_name("plain.wav");
                // Noise, so that all of it takes room.
                let noise = (0..192_000_u32).map(|n| (n.wrapping_mul(40_503) >> 3) as i16 / 4);
                write_wav(&plain, &noise.collect::<Vec<_>>());
                ffmpeg(&[&plain], output, to);
            })
        } else {
            film.numbered(name, 120, RATE, output)
        };
        let item = film.document.project.media.last_mut().unwrap();
        (item.length, item.has_audio) = (Some(120), is_sound);
        let file = film.folder().join("media").join(name);
        let bytes = fs::read(&file).unwrap();
        fs::write(&file, &bytes[..bytes.len() * 2 / 5]).unwrap();
        let expected = format!(
            "“{name}” breaks off before the end of a clip that uses it. It may be damaged, or \
             only a part of it was copied. Put a whole copy in its place, or shorten the clip."
        );
        // Past the place where it breaks off, across it, and before it.
        for (trim_start, length, is_whole) in [(90, 20, false), (10, 90, false), (5, 20, true)] {
            let part = Clip {
                trim_start,
                ..clip(source, 0, length)
            };
            film.document.project.tracks.clear();
            film.track(TrackKind::Footage, vec![part]);
            let done = film.export_with(&helper).await;
            match done {
                Ok(_) => assert!(is_whole, "{name} from {trim_start}"),
                Err(error) => {
                    assert!(!is_whole, "{name} from {trim_start}: {error}");
                    assert_eq!(error.to_string(), expected);
                    assert_clean(&mut film, &[]);
                }
            }
        }
    }
    assert_eq!(sounds, 4);
}

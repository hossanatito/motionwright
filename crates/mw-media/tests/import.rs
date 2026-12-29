//! Bringing files into a project.

mod common;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{Film, Steps, asked, ffmpeg, in_time, tools, views};
use mw_media::{
    Library, MediaError, News, Step, import, import_all, input_arguments, original,
    pretend_free_space, sound_at_speed,
};
use mw_project::{Edit, MediaId, MediaKind};
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

const VIDEO: &str = "-f lavfi -i testsrc2=s=128x72:r=30:d=1 -f lavfi -i sine=d=1 -shortest \
                     -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac";
/// It needs an editing copy.
const LARGE: &str = "-f lavfi -i testsrc2=s=1280x720:r=60:d=4 -f lavfi -i sine=d=4 -shortest \
                     -c:v mpeg4 -q:v 4 -c:a aac";
const PICTURE: &str = "-f lavfi -i testsrc2=s=64x36 -frames:v 1";

fn made(name: &str, arguments: &str) -> (TempDir, PathBuf) {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join(name);
    ffmpeg(arguments, &file);
    (folder, file)
}

fn copy_as(file: &Path, name: &str) -> PathBuf {
    let copy = file.with_file_name(name);
    std::fs::copy(file, &copy).unwrap();
    copy
}

/// Adds a few bytes that change nothing but the content.
fn change(file: &Path) {
    let mut content = std::fs::read(file).unwrap();
    content.extend(b"\0\0\0\x0cfree1234");
    std::fs::write(file, content).unwrap();
}

#[tokio::test]
async fn a_video_is_copied_and_added_with_what_the_window_shows() {
    let (_folder, file) = made("Holiday in Zoë's garden.MP4", VIDEO);
    let before = std::fs::read(&file).unwrap();
    let (_place, film) = Film::new();
    let steps = Steps::default();
    let tools = tools();
    let id = in_time(import(&film, &tools, &file, steps.hear()))
        .await
        .unwrap();

    let item = film.item(id);
    assert_eq!(item.file, "media/Holiday in Zoë's garden.MP4");
    assert_eq!((item.kind, item.length), (MediaKind::Video, Some(30)));
    assert_eq!(
        (item.width, item.height, item.has_audio),
        (Some(128), Some(72), true)
    );
    assert_eq!(
        std::fs::read(original(film.folder(), &item)).unwrap(),
        before
    );
    assert_eq!(std::fs::read(&file).unwrap(), before);

    // First it is copied and then prepared, and no share goes back.
    let steps = steps.all();
    let order = |step: &Step| match *step {
        Step::Copying(share) => share,
        Step::Preparing(share) => 2.0 + share,
    };
    assert!(steps.is_sorted_by_key(order), "{steps:?}");
    assert_eq!(steps.first(), Some(&Step::Copying(0.0)));
    assert!(steps.contains(&Step::Copying(1.0)));
    assert_eq!(steps.last(), Some(&Step::Preparing(1.0)));

    // Nothing is left to be made.
    let view = views(&film).0.view(id, Some(tools)).unwrap();
    assert!(!view.preparing, "{view:?}");
    assert!(view.video.is_some() && view.strip.is_some() && view.peaks.is_some());
    assert!(film.cache().iter().all(|name| !name.ends_with(".part")));

    // It is an undo step of its own, and undoing it leaves the file.
    film.undo();
    assert_eq!(film.document().project.media, []);
    assert_eq!(film.media(), ["Holiday in Zoë's garden.MP4"]);
}

#[tokio::test]
async fn sounds_and_pictures() {
    let (_place, film) = Film::new();
    let (_folder, song) = made("song.mp3", "-f lavfi -i sine=d=1.51 -c:a libmp3lame");
    let song = film.import(&song).await.unwrap();
    assert_eq!((song.kind, song.has_audio), (MediaKind::Audio, true));
    // An MP3 is padded a little.
    assert!(matches!(song.length, Some(45..=48)), "{song:?}");
    assert_eq!((song.width, song.height), (None, None));

    let (_folder, logo) = made("logo.png", PICTURE);
    let logo = film.import(&logo).await.unwrap();
    assert_eq!((logo.kind, logo.has_audio), (MediaKind::Image, false));
    assert_eq!(
        (logo.width, logo.height, logo.length),
        (Some(64), Some(36), None)
    );
}

#[tokio::test]
async fn a_taken_name_gets_a_number() {
    let (_folder, file) = made("Logo.png", PICTURE);
    let (_place, film) = Film::new();
    let mut names = Vec::new();
    // Windows takes the third for the first, so each has a folder of its own.
    for name in ["Logo.png", "Logo.png", "logo.PNG", "logo 2.png"] {
        change(&file);
        let folder = tempfile::tempdir().unwrap();
        let named = folder.path().join(name);
        std::fs::copy(&file, &named).unwrap();
        names.push(film.import(&named).await.unwrap().file);
    }
    assert_eq!(
        names,
        [
            "media/Logo.png",
            "media/Logo 2.png",
            "media/logo 3.PNG",
            "media/logo 2 2.png"
        ]
    );
    // The name of an item whose file is missing stays taken, and so does that of a file that
    // the project does not list.
    std::fs::remove_file(film.folder().join("media/Logo.png")).unwrap();
    std::fs::write(film.folder().join("media/logo 4.png"), "mine").unwrap();
    change(&file);
    assert_eq!(film.import(&file).await.unwrap().file, "media/Logo 5.png");
}

#[tokio::test]
async fn names_that_windows_does_not_allow_are_changed() {
    let (_folder, file) = made("a.png", PICTURE);
    let (_place, film) = Film::new();
    let long = format!("{}.png", "x".repeat(200));
    let mut names = vec![
        ("aux.png", "media/_aux.png"),
        ("no ending", "media/no ending.png"),
    ];
    names.push(("v1.2 final", "media/v1.2 final.png"));
    let short = format!("media/{}.png", "x".repeat(60));
    if cfg!(unix) {
        names.push((&long, &short));
        names.push(("a:b?.png", "media/a-b-.png"));
        names.push(("dot. .png", "media/dot.png"));
    }
    for (name, expected) in names {
        if cfg!(windows) && name == "aux.png" {
            continue;
        }
        change(&file);
        let named = copy_as(&file, name);
        assert_eq!(film.import(&named).await.unwrap().file, expected);
    }
}

#[tokio::test]
async fn the_same_file_twice_is_the_one_already_there() {
    let (_folder, file) = made("clip.mp4", VIDEO);
    let other = copy_as(&file, "same clip.mp4");
    let (_place, film) = Film::new();
    let first = film.import(&file).await.unwrap();
    let cache = film.cache();
    assert_eq!(film.import(&other).await.unwrap(), first);
    assert_eq!(film.document().project.media.len(), 1);
    assert_eq!(
        (film.media(), film.cache()),
        (vec!["clip.mp4".into()], cache.clone())
    );
    // Also when the cache was deleted and has to be made again.
    std::fs::remove_dir_all(film.folder().join(".motionwright/cache")).unwrap();
    assert_eq!(film.import(&other).await.unwrap(), first);
    // A file of the same size is not the same file.
    let mut content = std::fs::read(&other).unwrap();
    let last = content.len() - 1;
    content[last] ^= 1;
    std::fs::write(&other, content).unwrap();
    assert_ne!(film.import(&other).await.unwrap().id, first.id);

    // After an undo the file is still there, and is used again.
    film.undo();
    let again = film.import(&other).await.unwrap();
    assert_eq!(again.file, "media/same clip.mp4");
    assert_eq!(film.media(), ["clip.mp4", "same clip.mp4"]);
}

#[tokio::test]
async fn one_file_dropped_many_times_at_once_is_there_once() {
    let (_folder, file) = made("logo.png", PICTURE);
    let (_place, film) = Film::new();
    let imports: Vec<_> = (0..8)
        .map(|_| {
            let (film, file) = (film.clone(), file.clone());
            tokio::spawn(async move { film.import(&file).await.unwrap().id })
        })
        .collect();
    let mut ids = Vec::new();
    for import in imports {
        ids.push(import.await.unwrap());
    }
    ids.dedup();
    assert_eq!((ids.len(), film.media()), (1, vec!["logo.png".to_owned()]));
}

#[tokio::test]
async fn too_little_room_is_told_before_anything_is_copied() {
    let (_folder, file) = made("clip.mp4", LARGE);
    let size = std::fs::metadata(&file).unwrap().len();
    let (_place, film) = Film::new();
    let steps = Steps::default();
    let tools = tools();
    pretend_free_space(film.folder(), Some(5 * 1024 * 1024));
    let refused = in_time(import(&film, &tools, &file, steps.hear())).await;
    let error = refused.unwrap_err();
    let MediaError::NoRoom { needed, .. } = error else {
        panic!("{error:?}");
    };
    // The file, what is made of it, and something to spare.
    assert!(needed > size + 100 * 1024 * 1024, "{needed}");
    let text = error.to_string();
    assert!(text.starts_with("There is not enough room on the disk. This file needs 1"));
    assert!(text.ends_with(" MB, and 5 MB is free."), "{text}");
    assert_eq!(steps.all(), [Step::Copying(0.0)]);
    assert_eq!((film.media(), film.cache()), (vec![], vec![]));

    pretend_free_space(film.folder(), Some(needed));
    in_time(import(&film, &tools, &file, |_| {})).await.unwrap();
    pretend_free_space(film.folder(), None);
}

/// It can be far larger than the file itself.
#[tokio::test]
async fn the_editing_copy_needs_room_too() {
    let still = "-f lavfi -i color=s=1920x1080:r=5:d=20 -c:v mpeg4 -q:v 31";
    let (_folder, file) = made("still.avi", still);
    let size = std::fs::metadata(&file).unwrap().len();
    let (_place, film) = Film::new();
    pretend_free_space(film.folder(), Some(1));
    let refused = film.import(&file).await.unwrap_err();
    pretend_free_space(film.folder(), None);
    let MediaError::NoRoom { needed, .. } = refused else {
        panic!("{refused:?}");
    };
    let made = needed - size - 100 * 1024 * 1024;
    assert!(made > 20 * 1_000_000, "{made} of {size}");
}

/// Imports files together and answers with how each one ended, in their order.
async fn together(film: &Film, files: Vec<PathBuf>) -> Vec<Result<MediaId, MediaError>> {
    let ends: Arc<Mutex<Vec<_>>> = Arc::default();
    let hearing = ends.clone();
    let hear = move |number, news| {
        if let News::Done(result) = news {
            hearing.lock().unwrap().push((number, result));
        }
    };
    in_time(import_all(film, &tools(), files, hear)).await;
    let mut ends = std::mem::take(&mut *ends.lock().unwrap());
    ends.sort_by_key(|(number, _)| *number);
    ends.into_iter().map(|(_, result)| result).collect()
}

#[tokio::test]
async fn files_that_do_not_fit_together_are_refused_before_the_first_is_copied() {
    let (folder, one) = made("one.mp4", LARGE);
    let two = folder.path().join("two.mp4");
    let mut content = std::fs::read(&one).unwrap();
    content.push(0);
    std::fs::write(&two, content).unwrap();
    let text = folder.path().join("notes.txt");
    std::fs::write(&text, "Buy milk.").unwrap();

    let (_place, film) = Film::new();
    pretend_free_space(film.folder(), Some(0));
    let MediaError::NoRoom { needed: alone, .. } = film.import(&one).await.unwrap_err() else {
        panic!("it fits");
    };
    // Each fits alone, but the two do not.
    pretend_free_space(film.folder(), Some(alone + 1_000_000));
    let files = vec![one.clone(), text.clone(), two.clone(), one.clone()];
    let ends = together(&film, files).await;
    assert_eq!(ends.len(), 4);
    for number in [0, 2, 3] {
        let refused = ends[number].as_ref().unwrap_err().to_string();
        let start = "There is not enough room on the disk. These 3 files need ";
        assert!(refused.starts_with(start), "{refused}");
    }
    // It is told what is wrong with it, not that there is no room.
    let unknown = ends[1].as_ref().unwrap_err();
    assert!(!matches!(unknown, MediaError::NoRoom { .. }), "{unknown:?}");
    assert_eq!((film.media(), film.cache()), (vec![], vec![]));

    // The same file a second time takes no more room: there is some for two, but not for three.
    let spare = 100 << 20;
    pretend_free_space(film.folder(), Some(2 * (alone - spare) + spare + 1000));
    let ends = together(&film, vec![one.clone(), two, one]).await;
    pretend_free_space(film.folder(), None);
    let ids: Vec<_> = ends.into_iter().map(Result::unwrap).collect();
    assert_eq!((ids[0], film.media().len()), (ids[2], 2));
    assert_ne!(ids[0], ids[1]);
}

/// The first one has yet to write what is made of its file when the second one asks.
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn an_import_that_is_going_on_keeps_its_room() {
    let (_folder, one) = made("one.mp4", LARGE);
    let two = copy_as(&one, "two.mp4");
    change(&two);
    let (_place, film) = Film::new();
    pretend_free_space(film.folder(), Some(0));
    let MediaError::NoRoom { needed: alone, .. } = film.import(&two).await.unwrap_err() else {
        panic!("it fits");
    };
    pretend_free_space(film.folder(), Some(alone));
    let (begun, mut has_begun) = tokio::sync::mpsc::unbounded_channel();
    let (go_on, may_go_on) = std::sync::mpsc::channel::<()>();
    let may_go_on = Mutex::new(Some(may_go_on));
    let steps = move |step| {
        if step == Step::Preparing(0.0)
            && let Some(may_go_on) = may_go_on.lock().unwrap().take()
        {
            begun.send(()).unwrap();
            // It ends too when the test has failed. A thread of Tokio's must not simply stop, or
            // nobody may hear any more that a program has ended.
            let _ = tokio::task::block_in_place(|| may_go_on.recv());
        }
    };
    let first = {
        let film = film.clone();
        tokio::spawn(async move { in_time(import(&film, &tools(), &one, steps)).await })
    };
    in_time(has_begun.recv()).await.unwrap();
    let refused = film.import(&two).await.unwrap_err();
    assert!(matches!(refused, MediaError::NoRoom { .. }), "{refused:?}");
    go_on.send(()).unwrap();
    first.await.unwrap().unwrap();
    // Now the same room is there for the second one.
    film.import(&two).await.unwrap();
    pretend_free_space(film.folder(), None);
}

#[tokio::test]
async fn a_sound_at_another_speed_needs_room() {
    let (_folder, file) = made("song.wav", "-f lavfi -i sine=d=1");
    let (_place, film) = Film::new();
    let item = film.import(&file).await.unwrap();
    let at_speed = || {
        let cancel = CancellationToken::new();
        let (tools, film, item) = (tools(), film.clone(), item.clone());
        async move { in_time(sound_at_speed(&tools, film.folder(), &item, 150, cancel)).await }
    };
    let before = film.cache();
    pretend_free_space(film.folder(), Some(100 * 1024 * 1024));
    let refused = at_speed().await.unwrap_err();
    assert!(
        matches!(refused, MediaError::NoRoom { files: 1, .. }),
        "{refused:?}"
    );
    assert_eq!(film.cache(), before);
    pretend_free_space(film.folder(), None);
    at_speed().await.unwrap();
}

#[tokio::test]
async fn a_disk_that_fills_up_ends_an_import_and_leaves_nothing() {
    let (_folder, file) = made("clip.mp4", LARGE);
    // While it is copied, and while things are made of it.
    for is_copied in [false, true] {
        let (_place, film) = Film::new();
        let folder = film.folder().to_owned();
        let steps = move |step| {
            let is_now = match step {
                Step::Copying(share) => !is_copied && share == 0.0,
                Step::Preparing(share) => is_copied && share == 0.0,
            };
            if is_now {
                // What was looked at before had enough.
                pretend_free_space(&folder, Some(30 << 20));
            }
        };
        let ended = in_time(import(&film, &tools(), &file, steps)).await;
        pretend_free_space(film.folder(), None);
        let ended = ended.unwrap_err();
        let is_right = match is_copied {
            false => matches!(ended, MediaError::NoRoom { .. }),
            true => matches!(ended, MediaError::DiskFull),
        };
        assert!(is_right, "{ended:?}");
        assert_eq!((film.media(), film.cache()), (vec![], vec![]));
    }
}

/// Closes the project as soon as a step of an import comes that `is_it` waits for.
async fn closed_at(file: &Path, is_it: impl Fn(Step) -> bool + Send + Sync + 'static) {
    let (_place, film) = Film::new();
    let closing = film.clone();
    let steps = move |step| {
        if is_it(step) && !closing.closed().is_cancelled() {
            closing.close();
        }
    };
    let tools = tools();
    let error = in_time(import(&film, &tools, file, steps)).await;
    assert!(error.unwrap_err().is_cancelled());
    assert!(film.closed().is_cancelled(), "the step never came");
    assert_eq!((film.media(), film.cache()), (vec![], vec![]));
    assert_eq!(film.document().project.media, []);
}

#[tokio::test]
async fn closing_the_project_at_any_moment_leaves_nothing() {
    let (_folder, file) = made("clip.mov", LARGE);
    closed_at(&file, |_| true).await;
    closed_at(
        &file,
        |step| matches!(step, Step::Copying(share) if share > 0.0),
    )
    .await;
    closed_at(&file, |step| matches!(step, Step::Preparing(_))).await;
    closed_at(
        &file,
        |step| matches!(step, Step::Preparing(share) if share > 0.3),
    )
    .await;
    closed_at(&file, |step| step == Step::Preparing(1.0)).await;
}

#[tokio::test]
async fn a_project_that_refuses_the_file_does_not_keep_it() {
    let (_folder, file) = made("logo.png", PICTURE);
    let (_place, film) = Film::new();
    let refusing = Refusing(film.clone());
    let tools = tools();
    let refused = in_time(import(&refusing, &tools, &file, |_| {})).await;
    assert_eq!(refused.unwrap_err().to_string(), "No, thank you.");
    assert_eq!((film.media(), film.cache()), (vec![], vec![]));
}

#[derive(Clone)]
struct Refusing(Film);

impl Library for Refusing {
    fn folder(&self) -> &Path {
        self.0.folder()
    }

    fn document(&self) -> Arc<mw_project::Document> {
        self.0.document()
    }

    fn closed(&self) -> tokio_util::sync::CancellationToken {
        self.0.closed()
    }

    fn add(&self, _: &str, _: mw_project::MediaItem) -> Result<(), String> {
        Err("No, thank you.".into())
    }
}

/// The cache may be deleted at any time, so also now.
#[tokio::test]
async fn a_cache_deleted_in_the_middle_of_an_import_leaves_no_half_file() {
    let (_folder, file) = made("clip.mkv", LARGE);
    let (_place, film) = Film::new();
    let cache = film.folder().join(".motionwright/cache");
    let steps = move |step| {
        if step == Step::Preparing(0.0) && cache.exists() {
            std::fs::remove_dir_all(&cache).unwrap();
        }
    };
    let tools = tools();
    let refused = in_time(import(&film, &tools, &file, steps)).await;
    refused.unwrap_err();
    assert_eq!((film.media(), film.cache()), (vec![], vec![]));
    film.import(&file).await.unwrap();
}

/// Such as a download that stopped. What is there can be used, and the last picture stays.
#[tokio::test]
async fn a_video_that_breaks_off_is_as_long_as_it_says() {
    let plain = "-f lavfi -i testsrc2=s=128x72:r=30:d=3 -c:v libx264 -g 15 -pix_fmt yuv420p \
                 -movflags +faststart";
    let (_folder, file) = made("clip.mp4", plain);
    let whole = std::fs::read(&file).unwrap();
    std::fs::write(&file, &whole[..whole.len() * 2 / 3]).unwrap();
    let (_place, film) = Film::new();
    let item = film.import(&file).await.unwrap();
    assert_eq!(item.length, Some(90));
    let frames = asked(&film.cached(".mp4"), "stream=nb_frames");
    assert_eq!(frames.trim(), "nb_frames=90");
}

#[tokio::test]
async fn links_do_not_lead_an_import_out_of_the_project() {
    if cfg!(windows) {
        // Making a link needs special rights there.
        return;
    }
    let (folder, file) = made("logo.png", PICTURE);
    let (_place, film) = Film::new();
    let outside = folder.path().join("outside");
    std::fs::create_dir(&outside).unwrap();
    std::fs::remove_dir(film.folder().join("media")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, film.folder().join("media")).unwrap();
    film.import(&file).await.unwrap_err();
    assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
}

#[cfg(windows)]
#[tokio::test]
async fn junctions_do_not_lead_an_import_out_of_the_project() {
    let (folder, file) = made("logo.png", PICTURE);
    for inside in ["media", ".motionwright/cache"] {
        let outside = folder.path().join(inside.replace('/', "-"));
        std::fs::create_dir(&outside).unwrap();
        let (_place, film) = Film::new();
        let link = film.folder().join(inside);
        if link.exists() {
            std::fs::remove_dir_all(&link).unwrap();
        }
        common::junction(&link, &outside);
        film.import(&file).await.unwrap_err();
        assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0, "{inside}");
    }
}

/// A user may drop 40 files, and goes on editing.
#[tokio::test(flavor = "multi_thread", worker_threads = 5)]
async fn one_editing_copy_is_made_after_the_other() {
    let (_folder, file) = made(
        "clip.avi",
        "-f lavfi -i testsrc2=s=640x360:r=24:d=2 -c:v mpeg4",
    );
    let (_place, film) = Film::new();
    // How many copies are being made, how many were at once, and how many there were.
    let counts: Arc<Mutex<(u32, u32, u32)>> = Arc::default();
    let imports: Vec<_> = (0..4)
        .map(|number| {
            let named = copy_as(&file, &format!("{number}.avi"));
            let mut content = std::fs::read(&named).unwrap();
            content.push(number);
            std::fs::write(&named, content).unwrap();
            let (film, counts) = (film.clone(), counts.clone());
            let was_there = AtomicBool::new(false);
            let steps = move |step| {
                // These have no sound, so up to 0.8 FFmpeg makes the copy. It has to say how far
                // it is, also when it is quick.
                let is_copy = matches!(step, Step::Preparing(share) if share > 0.0 && share < 0.85);
                if !is_copy || was_there.swap(true, Ordering::Relaxed) {
                    return;
                }
                {
                    let mut counts = counts.lock().unwrap();
                    counts.0 += 1;
                    counts.1 = counts.1.max(counts.0);
                    counts.2 += 1;
                }
                // The copy is not done before this returns. Another one would show itself.
                tokio::task::block_in_place(|| {
                    std::thread::sleep(Duration::from_millis(500));
                });
                counts.lock().unwrap().0 -= 1;
            };
            tokio::spawn(async move {
                in_time(import(&film, &tools(), &named, steps))
                    .await
                    .unwrap();
            })
        })
        .collect();
    for import in imports {
        import.await.unwrap();
    }
    assert_eq!(*counts.lock().unwrap(), (0, 1, 4));
}

/// Such as a recording that is still going on.
#[tokio::test]
async fn a_file_that_grows_has_the_length_that_was_copied() {
    let (_folder, file) = made(
        "live.mkv",
        "-f lavfi -i testsrc2=s=640x360:r=24:d=4,noise=alls=40:allf=t -c:v mpeg4 -q:v 3",
    );
    let whole = std::fs::read(&file).unwrap();
    assert!(whole.len() > 2 << 20);
    std::fs::write(&file, &whole[..whole.len() / 2]).unwrap();
    let (_place, film) = Film::new();
    let growing = file.clone();
    let steps = move |step| {
        if matches!(step, Step::Copying(share) if share > 0.0) {
            std::fs::write(&growing, &whole).unwrap();
        }
    };
    let id = in_time(import(&film, &tools(), &file, steps))
        .await
        .unwrap();
    assert_eq!(film.item(id).length, Some(120));
}

/// Its first bytes tell its size. To decode it would take a gigabyte and more.
#[tokio::test]
async fn a_picture_of_more_than_250_million_pixels_is_refused() {
    let folder = tempfile::tempdir().unwrap();
    let (_place, film) = Film::new();
    let side = |side: u32| side.to_be_bytes();
    let png = |width, height| {
        let start = &b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR"[..];
        [start, &side(width), &side(height), b"\x08\x02\0\0\0"].concat()
    };
    let jpeg = b"\xff\xd8\xff\xe0\0\x04ab\xff\xc2\0\x0b\x08\x40\0\x40\0\x01\x01\x11\0".to_vec();
    let bmp = {
        let mut bmp = b"BM".to_vec();
        bmp.extend([0; 12]);
        bmp.extend(40_u32.to_le_bytes());
        bmp.extend(20_000_i32.to_le_bytes());
        // From top to bottom.
        bmp.extend((-20_000_i32).to_le_bytes());
        bmp
    };
    for (name, content) in [
        ("a.png", png(20_000, 12_501)),
        ("huge.png", png(u32::MAX >> 1, u32::MAX >> 1)),
        ("a.jpg", jpeg),
        ("a.bmp", bmp),
    ] {
        let file = folder.path().join(name);
        std::fs::write(&file, content).unwrap();
        let refused = film.import(&file).await.unwrap_err().to_string();
        assert_eq!(
            refused,
            "This picture is too large. MotionWright takes pictures of up to 250 million \
             pixels. Make it smaller, and import that.",
            "{name}"
        );
    }
}

/// The names in `media/` are the user's, so the export needs the same care with them.
#[tokio::test]
async fn an_imported_file_with_a_strange_name_can_be_read_again() {
    let (_folder, file) = made("a.png", PICTURE);
    let (_place, film) = Film::named("100%d 'done' [x] 🎬");
    let item = film.import(&copy_as(&file, "-i %03d.png")).await.unwrap();
    let input = input_arguments(
        &original(film.folder(), &item),
        Some(mw_media::PictureFormat::Png),
    );
    let mut command = std::process::Command::new(tools().ffmpeg);
    command.args(["-v", "error", "-nostdin"]).args(input);
    let output = command
        .args(["-f", "rawvideo", "-pix_fmt", "gray", "-"])
        .output()
        .unwrap();
    assert_eq!(output.stdout.len(), 64 * 36);
}

#[tokio::test]
async fn an_item_that_was_taken_off_the_list_can_be_imported_again() {
    let (_folder, file) = made("logo.png", PICTURE);
    let (_place, film) = Film::new();
    let first = film.import(&file).await.unwrap();
    let remove = Edit::RemoveMedia { media_id: first.id };
    film.edit(remove, "Remove").unwrap();
    let second = film.import(&file).await.unwrap();
    assert_eq!(
        (second.file, film.media()),
        (first.file, vec!["logo.png".into()])
    );
}

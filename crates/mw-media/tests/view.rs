//! What the window is told of an item, and that it always comes to an end.

mod common;

use std::path::PathBuf;

use common::{Film, ffmpeg, in_time, settled, tools, views};
use mw_media::{Library, View, clean_up, original, pretend_free_space, sound_at_speed};
use mw_project::{MediaId, MediaItem};
use tempfile::TempDir;

/// It needs an editing copy.
const VIDEO: &str = "-f lavfi -i testsrc2=s=320x180:r=24:d=2 -f lavfi -i sine=d=2 -shortest \
                     -c:v mpeg4 -c:a aac";

async fn film_with(name: &str, arguments: &str) -> (TempDir, Film, MediaItem) {
    let (place, film) = Film::new();
    let file = place.path().join(name);
    ffmpeg(arguments, &file);
    let item = film.import(&file).await.unwrap();
    (place, film, item)
}

fn delete_cache(film: &Film) {
    std::fs::remove_dir_all(film.folder().join(".motionwright/cache")).unwrap();
}

/// The file that an address stands for.
fn file_at(film: &Film, address: &str) -> PathBuf {
    let id = film.document().project.id.0.to_string();
    let (_, path) = address.split_once(&format!("/{id}/")).unwrap();
    film.folder().join(path.split('?').next().unwrap())
}

#[tokio::test]
async fn everything_is_made_again_after_the_cache_was_deleted() {
    let (_place, film, item) = film_with("clip.mov", VIDEO).await;
    let before = film.view(item.id).await;
    let cache = film.cache();
    delete_cache(&film);

    let (views, mut told) = views(&film);
    let first = views.view(item.id, Some(tools())).unwrap();
    // It has answered before anything was made.
    let nothing = View {
        preparing: true,
        ..View::default()
    };
    assert_eq!(first, nothing);
    let again = settled(&views, &mut told, item.id).await;
    assert_eq!(again, before);
    assert_eq!(film.cache(), cache);
    for address in [again.video, again.peaks, again.strip.map(|strip| strip.url)] {
        let file = file_at(&film, &address.unwrap());
        assert!(file.metadata().unwrap().len() > 0, "{}", file.display());
    }
    assert_eq!(again.picture, None);

    // Only what is missing is made.
    std::fs::remove_file(film.cached(".jpg")).unwrap();
    let old = film.cached(".mp4").metadata().unwrap().modified().unwrap();
    let part = views.view(item.id, Some(tools())).unwrap();
    assert!(part.preparing && part.video.is_some() && part.strip.is_none());
    settled(&views, &mut told, item.id).await;
    assert_eq!(
        film.cached(".mp4").metadata().unwrap().modified().unwrap(),
        old
    );
}

#[tokio::test]
async fn pictures_need_nothing_and_change_their_address_with_the_file() {
    let picture = "-f lavfi -i testsrc2=s=64x36 -frames:v 1";
    let (place, film, item) = film_with("a 100%#1.png", picture).await;
    let (views, _) = views(&film);
    let view = views.view(item.id, None).unwrap();
    assert!(!view.preparing);
    let address = view.picture.unwrap();
    assert!(
        address.contains("/media/a%20100%25%231.png?v="),
        "{address}"
    );

    let other = place.path().join("other.png");
    ffmpeg("-f lavfi -i testsrc2=s=80x36 -frames:v 1", &other);
    std::fs::copy(other, original(film.folder(), &item)).unwrap();
    let new = views.view(item.id, None).unwrap();
    assert_ne!(new.picture.unwrap(), address);
}

#[tokio::test]
async fn a_file_that_was_replaced_gets_new_pictures() {
    let (place, film, item) = film_with("clip.mov", VIDEO).await;
    let before = film.view(item.id).await;
    let other = place.path().join("other.mov");
    ffmpeg("-f lavfi -i testsrc2=s=64x36:r=24:d=1 -c:v mpeg4", &other);
    std::fs::copy(other, original(film.folder(), &item)).unwrap();
    let after = film.view(item.id).await;
    assert!(after.video.is_some() && after.video != before.video);
    assert_eq!(after.peaks, None);
}

/// Otherwise the window would ask, and FFmpeg would try, for ever.
#[tokio::test]
async fn a_file_that_cannot_be_prepared_comes_to_an_end_and_is_tried_once() {
    let (_place, film, item) = film_with("clip.mov", VIDEO).await;
    let own = original(film.folder(), &item);
    let good = std::fs::read(&own).unwrap();
    std::fs::write(&own, "this is no film").unwrap();
    let (views, mut told) = views(&film);
    assert_eq!(settled(&views, &mut told, item.id).await, View::default());
    assert_eq!(views.view(item.id, Some(tools())).unwrap(), View::default());
    assert!(told.is_empty());
    // The right file is put back.
    std::fs::write(&own, good).unwrap();
    assert!(settled(&views, &mut told, item.id).await.video.is_some());
    // A file that is not there has nothing to show.
    std::fs::remove_file(&own).unwrap();
    assert_eq!(settled(&views, &mut told, item.id).await, View::default());
}

#[tokio::test]
async fn without_the_programs_nothing_is_waited_for() {
    let (_place, film, item) = film_with("clip.mov", VIDEO).await;
    delete_cache(&film);
    let (views, mut told) = views(&film);
    let view = views.view(item.id, None).unwrap();
    assert_eq!(view, View::default());
    // Once they are there, it goes on.
    assert!(settled(&views, &mut told, item.id).await.video.is_some());
    let gone = MediaId(Default::default());
    assert_eq!(
        views.view(gone, None).unwrap_err(),
        "This file is no longer in the project."
    );
}

#[tokio::test]
async fn closing_the_project_ends_the_work_without_a_word() {
    let long = "-f lavfi -i testsrc2=s=1920x1080:r=24:d=20 -c:v mpeg4 -q:v 8";
    let (place, film) = Film::new();
    let file = place.path().join("long.avi");
    ffmpeg(long, &file);
    // As an import would leave it, but without waiting for its copy.
    std::fs::copy(&file, film.folder().join("media/long.avi")).unwrap();
    let item: MediaItem = serde_json::from_value(serde_json::json!({
        "id": "00000000-0000-4000-8000-0000000000b1", "file": "media/long.avi",
        "kind": "video", "length": 600, "width": 1920, "height": 1080, "hasAudio": false,
    }))
    .unwrap();
    film.add("long.avi", item.clone()).unwrap();
    let (views, mut told) = views(&film);
    assert!(views.view(item.id, Some(tools())).unwrap().preparing);
    drop(views);
    in_time(async {
        // The copy is being written.
        while !film.cache().iter().any(|name| name.ends_with(".part")) {
            tokio::task::yield_now().await;
        }
    })
    .await;
    film.close();
    // The sender goes away with the work, which has the last `views`.
    assert_eq!(in_time(told.recv()).await, None);
    assert!(film.cache().iter().all(|name| !name.ends_with(".part")));
    assert!(film.cache().iter().all(|name| !name.ends_with(".mp4")));
}

#[tokio::test]
async fn what_a_crash_left_never_counts() {
    let (_place, film, item) = film_with("clip.mov", VIDEO).await;
    let copy = film.cached(".mp4");
    // As if the app had ended while it wrote the copy.
    std::fs::rename(&copy, copy.with_file_name("0000.part")).unwrap();
    let (views, mut told) = views(&film);
    let view = views.view(item.id, None).unwrap();
    assert_eq!(view.video, None);
    clean_up(film.folder());
    assert!(film.cache().iter().all(|name| !name.ends_with(".part")));
    assert!(settled(&views, &mut told, item.id).await.video.is_some());
}

#[tokio::test]
async fn a_sound_is_made_once_for_all_who_ask() {
    let (_place, film, item) = film_with("song.m4a", "-f lavfi -i sine=d=2 -c:a aac").await;
    delete_cache(&film);
    let tools = tools();
    let ask = |speed| sound_at_speed(&tools, film.folder(), &item, speed, film.closed());
    let (a, b, c) = in_time(async { tokio::join!(ask(150), ask(150), ask(100)) }).await;
    let (a, c) = (a.unwrap(), c.unwrap());
    assert_eq!(a, b.unwrap());
    assert!(a != c && a.is_file() && c.is_file());
    let sounds = film
        .cache()
        .into_iter()
        .filter(|name| name.ends_with(".wav"));
    assert_eq!(sounds.count(), 2);
    let header = std::fs::read(&a).unwrap();
    assert_eq!(
        (&header[..4], &header[36..40]),
        (&b"RIFF"[..], &b"data"[..])
    );

    for (speed, reason) in [(9, "The speed has to be"), (1001, "The speed has to be")] {
        let refused = in_time(ask(speed)).await.unwrap_err().to_string();
        assert!(refused.starts_with(reason), "{refused}");
    }
    let silent = MediaItem {
        has_audio: false,
        ..item.clone()
    };
    let refused = sound_at_speed(&tools, film.folder(), &silent, 100, film.closed()).await;
    assert_eq!(refused.unwrap_err().to_string(), "This file has no sound.");
    std::fs::remove_file(original(film.folder(), &item)).unwrap();
    let refused = in_time(ask(100)).await.unwrap_err();
    assert_eq!(refused.to_string(), "The file is not there any more.");
}

/// The window would hold a large photo in memory as a whole. It gets a smaller one.
#[tokio::test]
async fn a_large_photo_gets_a_smaller_copy_for_the_window() {
    // The left half is see-through, and the top is darker.
    let clear = "color=red:s=5000x2500,format=rgba,geq=r='if(lt(Y,H/2),90,200)':g=0:b=0:\
                 a='if(lt(X,W/2),0,255)'";
    let (place, film) = Film::new();
    let made = |name: &str, source: &str| {
        let file = place.path().join(name);
        common::ffmpeg_with(&["-f", "lavfi", "-i", source, "-frames:v", "1"], &file);
        file
    };
    let item = film.import(&made("clear.png", clear)).await.unwrap();
    assert_eq!((item.width, item.height), (Some(5000), Some(2500)));
    let small = file_at(&film, &film.view(item.id).await.picture.unwrap());
    let about = common::asked(&small, "stream=codec_name,width,height");
    assert_eq!(about.trim(), "codec_name=png|width=3840|height=1920");
    let pixels = common::decoded(
        &small,
        "-vf scale=2:2:flags=neighbor,format=rgba -f rawvideo",
    );
    let see_through: Vec<_> = pixels.chunks(4).map(|pixel| pixel[3]).collect();
    assert_eq!(see_through, [0, 255, 0, 255]);

    // A photo held upright, as `probe.rs` has one.
    let flat = made(
        "flat.jpg",
        "color=black:s=4000x2000,drawbox=w=2000:h=2000:c=white:t=fill",
    );
    let flat = std::fs::read(flat).unwrap();
    let mut turned = flat[..2].to_vec();
    turned.extend(b"\xff\xe1\x00\x22Exif\0\0II*\0\x08\0\0\0");
    turned.extend(b"\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0");
    turned.extend(&flat[2..]);
    let file = place.path().join("held.jpg");
    std::fs::write(&file, turned).unwrap();
    let item = film.import(&file).await.unwrap();
    assert_eq!((item.width, item.height), (Some(2000), Some(4000)));
    let small = file_at(&film, &film.view(item.id).await.picture.unwrap());
    let about = common::asked(
        &small,
        "stream=codec_name,width,height:frame_side_data=rotation",
    );
    assert_eq!(about.trim(), "codec_name=mjpeg|width=1920|height=3840");
    // A turn with the clock brings the left side to the top.
    let halves = "-vf scale=1:2:flags=area,format=gray -f rawvideo";
    let halves = common::decoded(&small, halves);
    assert!(halves[0] > 225 && halves[1] < 30, "{halves:?}");

    // It is made again when the cache is gone, and the export has the user's own.
    delete_cache(&film);
    let (views, mut told) = views(&film);
    assert_eq!(views.view(item.id, None).unwrap(), View::default());
    let first = views.view(item.id, Some(tools())).unwrap();
    assert!(first.preparing && first.picture.is_none());
    settled(&views, &mut told, item.id).await.picture.unwrap();
    assert_eq!(
        std::fs::read(original(film.folder(), &item)).unwrap(),
        std::fs::read(file).unwrap()
    );
}

/// A small one that only takes much room in the file, and one just within the limits.
#[tokio::test]
async fn only_a_large_photo_gets_a_copy() {
    let (_place, film, item) =
        film_with("a.png", "-f lavfi -i testsrc2=s=3840x40 -frames:v 1").await;
    assert!(
        film.view(item.id)
            .await
            .picture
            .unwrap()
            .contains("/media/a.png?v=")
    );
    let own = original(film.folder(), &item);
    let mut content = std::fs::read(&own).unwrap();
    content.resize(21_000_000, 0);
    std::fs::write(&own, content).unwrap();
    let small = film.view(item.id).await.picture.unwrap();
    assert!(small.contains("/.motionwright/cache/media/"), "{small}");
    assert!(file_at(&film, &small).metadata().unwrap().len() < 1_000_000);
}

#[tokio::test]
async fn an_item_is_tried_again_once_ffmpeg_can_be_run() {
    let (_place, film, item) = film_with("song.wav", "-f lavfi -i sine=d=1").await;
    delete_cache(&film);
    let (views, mut told) = views(&film);
    let gone = mw_runtime::Tools {
        ffmpeg: "no such program".into(),
        ffprobe: "no such program".into(),
        ..tools()
    };
    assert!(views.view(item.id, Some(gone.clone())).unwrap().preparing);
    assert_eq!(in_time(told.recv()).await, Some(item.id));
    // The window asks because it was told to, and that comes to an end.
    assert!(!views.view(item.id, Some(gone)).unwrap().preparing);
    assert!(settled(&views, &mut told, item.id).await.peaks.is_some());
}

#[tokio::test]
async fn an_item_is_tried_again_once_there_is_room() {
    let (_place, film, item) = film_with(
        "clip.mp4",
        "-f lavfi -i testsrc2=s=64x36:r=30:d=1 -c:v libx264 -g 30 -pix_fmt yuv420p",
    )
    .await;
    delete_cache(&film);
    let (views, mut told) = views(&film);
    pretend_free_space(film.folder(), Some(1_000_000));
    assert!(views.view(item.id, Some(tools())).unwrap().preparing);
    let view = settled(&views, &mut told, item.id).await;
    assert!(view.strip.is_none(), "{view:?}");
    // As long as nothing has changed, nobody tries again, however often the window asks.
    for _ in 0..3 {
        assert!(!views.view(item.id, Some(tools())).unwrap().preparing);
    }
    pretend_free_space(film.folder(), None);
    assert!(views.view(item.id, Some(tools())).unwrap().preparing);
    assert!(settled(&views, &mut told, item.id).await.strip.is_some());
}

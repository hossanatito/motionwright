//! What MotionWright finds in a file.

mod common;

use std::path::{Path, PathBuf};

use common::{Film, ffmpeg, ffmpeg_with, in_time, tools};
use mw_media::{Library as _, MediaError, PictureFormat, Probe, Sound, probe, probe_of};
use mw_project::MediaKind;
use mw_runtime::Tools;
use tempfile::TempDir;

const TEST_PICTURE: &str = "-f lavfi -i testsrc2=s=320x180:r=30:d=2";
const H264: &str = "-c:v libx264 -preset ultrafast -pix_fmt yuv420p";

fn place(name: &str) -> (TempDir, PathBuf) {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join(name);
    (folder, file)
}

async fn look(file: &Path) -> Result<Probe, MediaError> {
    in_time(probe(&tools(), file, &Default::default())).await
}

/// Makes a file with FFmpeg and looks into it.
async fn made(name: &str, arguments: &str) -> Probe {
    let (_folder, file) = place(name);
    ffmpeg(arguments, &file);
    look(&file).await.unwrap()
}

#[tokio::test]
async fn an_ordinary_video() {
    let sound = "-f lavfi -i sine=d=2 -c:a aac -shortest";
    let found = made("a.mp4", &format!("{TEST_PICTURE} {sound} {H264}")).await;
    assert_eq!(found.kind, MediaKind::Video);
    assert_eq!((found.width, found.height), (Some(320), Some(180)));
    assert_eq!(found.frames(30.0), Some(60));
    assert_eq!(
        found.sound,
        Some(Sound {
            stream: 1,
            channels: 1
        })
    );
    let video = found.video.unwrap();
    assert_eq!((&*video.codec, &*video.pixels), ("h264", "yuv420p"));
    assert_eq!(video.average_rate, Some(30.0));
    assert!(video.is_mp4 && !video.is_turned && video.has_square_pixels);
}

#[tokio::test]
async fn another_rate_is_counted_in_the_frames_of_the_project() {
    let source = "-f lavfi -i testsrc2=s=320x180:r=30000/1001:d=10";
    let found = made("a.mp4", &format!("{source} {H264}")).await;
    // 300 pictures that last 10.01 seconds.
    assert_eq!(found.frames(30.0), Some(300));
    assert_eq!(found.frames(30_000.0 / 1001.0), Some(300));
    assert_eq!(found.frames(25.0), Some(250));
}

#[tokio::test]
async fn an_uneven_rate_and_a_length_that_the_file_does_not_tell() {
    // Every third picture is left out, but not the first nor the last of 2 seconds.
    let uneven = "-vf select=not(eq(mod(n\\,3)\\,1)) -fps_mode vfr";
    let found = made("a.mp4", &format!("{TEST_PICTURE} {uneven} {H264}")).await;
    assert_eq!(found.frames(30.0), Some(60));
    // As browsers record.
    let live = "-c:v libvpx -deadline realtime -live 1 -f webm";
    let found = made("a.webm", &format!("{TEST_PICTURE} {live}")).await;
    assert!(matches!(found.frames(30.0), Some(59..=61)), "{found:?}");
    assert!(!found.video.unwrap().is_mp4);
}

#[tokio::test]
async fn a_video_filmed_upright_is_told_upright() {
    let (_folder, file) = place("a.mp4");
    let flat = file.with_file_name("flat.mp4");
    ffmpeg(&format!("{TEST_PICTURE} {H264}"), &flat);
    let input = flat.to_str().unwrap();
    ffmpeg_with(
        &["-display_rotation:v:0", "90", "-i", input, "-c", "copy"],
        &file,
    );
    let found = look(&file).await.unwrap();
    assert_eq!((found.width, found.height), (Some(180), Some(320)));
    assert!(found.video.unwrap().is_turned);
}

#[tokio::test]
async fn hdr_as_an_iphone_films_it() {
    let hdr = "-pix_fmt yuv420p10le -c:v libx265 -preset ultrafast -x265-params \
               log-level=none:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc \
               -color_primaries bt2020 -color_trc arib-std-b67 -colorspace bt2020nc -tag:v hvc1";
    let found = made("a.mov", &format!("{TEST_PICTURE} {hdr}")).await;
    let video = found.video.unwrap();
    assert_eq!((&*video.codec, &*video.pixels), ("hevc", "yuv420p10le"));
    assert!(video.colour.is_hdr() && !video.colour.is_shown_right());
}

#[tokio::test]
async fn pixels_that_are_not_square() {
    let wide = "-vf setsar=4/3";
    let found = made("a.mp4", &format!("{TEST_PICTURE} {wide} {H264}")).await;
    assert_eq!((found.width, found.height), (Some(427), Some(180)));
    assert!(!found.video.unwrap().has_square_pixels);
}

#[tokio::test]
async fn sounds() {
    let sine = "-f lavfi -i sine=d=2";
    for (name, codec) in [
        ("a.mp3", "-c:a libmp3lame"),
        ("a.wav", ""),
        ("a.m4a", "-c:a aac"),
        ("a.flac", ""),
        ("a.ogg", "-c:a libopus"),
    ] {
        let found = made(name, &format!("{sine} {codec}")).await;
        assert_eq!(found.kind, MediaKind::Audio, "{name}");
        assert_eq!(found.sound.unwrap().stream, 0, "{name}");
        assert_eq!(found.width, None, "{name}");
        let length = found.seconds.unwrap();
        assert!((1.95..2.1).contains(&length), "{name}: {length}");
    }
}

#[tokio::test]
async fn a_song_with_a_cover_is_a_sound() {
    let (_folder, file) = place("a.mp3");
    let cover = file.with_file_name("cover.jpg");
    ffmpeg("-f lavfi -i testsrc2=s=64x64 -frames:v 1", &cover);
    let cover = cover.to_str().unwrap();
    let mut arguments = vec!["-f", "lavfi", "-i", "sine=d=2", "-i", cover];
    arguments.extend(["-map", "0", "-map", "1", "-c:v", "copy"]);
    arguments.extend(["-disposition:v", "attached_pic"]);
    ffmpeg_with(&arguments, &file);
    let found = look(&file).await.unwrap();
    assert_eq!(
        (found.kind, found.sound.unwrap().stream),
        (MediaKind::Audio, 0)
    );
}

#[tokio::test]
async fn pictures() {
    let picture = "-f lavfi -i testsrc2=s=64x36 -frames:v 1";
    let clear = "-f lavfi -i color=red@0.5:s=64x36,format=rgba -frames:v 1";
    for (name, arguments, format) in [
        ("a.png", picture, PictureFormat::Png),
        ("clear.png", clear, PictureFormat::Png),
        ("a.jpg", picture, PictureFormat::Jpeg),
        ("a.webp", picture, PictureFormat::Webp),
        ("a.bmp", picture, PictureFormat::Bmp),
    ] {
        let found = made(name, arguments).await;
        assert_eq!(found.kind, MediaKind::Image, "{name}");
        assert_eq!(found.picture, Some(format), "{name}");
        assert_eq!((found.width, found.height), (Some(64), Some(36)), "{name}");
        assert_eq!((found.sound, found.frames(30.0)), (None, None), "{name}");
    }
}

/// Phones write how a photo was held into its EXIF part.
#[tokio::test]
async fn a_photo_held_upright_is_told_upright() {
    let (_folder, file) = place("a.jpg");
    ffmpeg("-f lavfi -i testsrc2=s=64x36 -frames:v 1", &file);
    let photo = std::fs::read(&file).unwrap();
    let mut turned = photo[..2].to_vec();
    turned.extend(b"\xff\xe1\x00\x22Exif\0\0II*\0\x08\0\0\0");
    // One entry: the orientation, a short number, 6.
    turned.extend(b"\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0");
    turned.extend(&photo[2..]);
    std::fs::write(&file, turned).unwrap();
    let found = look(&file).await.unwrap();
    assert_eq!((found.width, found.height), (Some(36), Some(64)));
}

#[tokio::test]
async fn moving_pictures_are_videos() {
    let moving = "-f lavfi -i testsrc2=s=64x36:r=10:d=1";
    for (name, format) in [("a.gif", "gif"), ("a.png", "apng")] {
        let found = made(name, &format!("{moving} -f {format}")).await;
        assert_eq!(found.kind, MediaKind::Video, "{name}");
        let frames = found.frames(30.0).unwrap();
        assert!((29..=31).contains(&frames), "{name}: {frames}");
    }
}

#[tokio::test]
async fn what_cannot_be_used_is_refused_in_plain_words() {
    let (_folder, file) = place("a.mp4");
    let refusal = async |content: &[u8]| {
        std::fs::write(&file, content).unwrap();
        look(&file).await.unwrap_err().to_string()
    };
    let unknown = "MotionWright cannot read this kind of file.";
    assert_eq!(refusal(b"").await, "This file is empty.");
    assert_eq!(refusal(b"Dear diary,\nit rained.\n").await, unknown);
    assert_eq!(refusal(b"<html><p>Not found</p></html>").await, unknown);
    assert_eq!(refusal(&[0x47; 5000]).await, unknown);
    let picture = "MotionWright cannot use this kind of picture. Save it as a PNG or a JPEG, and \
                   import that.";
    assert_eq!(
        refusal(b"\0\0\0\x18ftypheic\0\0\0\0mif1heic").await,
        picture
    );
    // Cut off after its first bytes.
    assert_eq!(refusal(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR").await, unknown);

    let folder = file.parent().unwrap();
    assert_eq!(
        look(folder).await.unwrap_err().to_string(),
        "This is a folder. Import the files in it instead."
    );
    assert_eq!(
        look(&folder.join("gone.mp4"))
            .await
            .unwrap_err()
            .to_string(),
        "The file is not there any more."
    );
}

/// A name must never be read as an option, a pattern, a list of files or an address.
#[tokio::test]
async fn names_mean_nothing_but_the_file() {
    let folder = tempfile::tempdir().unwrap();
    let inside = folder.path().join("100%d [new] 'it's' ünï 🎬");
    std::fs::create_dir(&inside).unwrap();
    let video = folder.path().join("plain.mp4");
    ffmpeg(&format!("{TEST_PICTURE} {H264}"), &video);
    let picture = folder.path().join("plain.png");
    ffmpeg("-f lavfi -i testsrc2=s=64x36 -frames:v 1", &picture);

    let mut stems = vec![
        "-i",
        "%03d",
        "%",
        "[a]{b}",
        "a 'b' c",
        "zoë 🎬",
        "concat;",
        "-",
    ];
    if cfg!(unix) {
        // Windows allows none of these in a name.
        stems.extend(["concat:a|b", "http:", "*?", "\"q\"", "back\\slash"]);
    }
    for stem in stems {
        for (from, ending) in [(&video, "mp4"), (&picture, "png")] {
            let file = inside.join(format!("{stem}.{ending}"));
            std::fs::copy(from, &file).unwrap();
            let found = look(&file).await;
            let found = found.unwrap_or_else(|error| panic!("{}: {error:?}", file.display()));
            assert_eq!(found.kind == MediaKind::Video, ending == "mp4");
        }
    }
}

/// Some kinds of files have to be read from start to end, which takes long for a long recording.
#[tokio::test]
async fn an_item_is_looked_into_once_for_each_content() {
    let (_folder, film) = Film::new();
    let (_other, file) = place("a.mkv");
    ffmpeg(&format!("{TEST_PICTURE} {H264}"), &file);
    let item = film.import(&file).await.unwrap();
    let nothing = Tools {
        ffprobe: "no such program".into(),
        ..tools()
    };
    let project = film.folder().to_owned();
    let ask = async |tools: &Tools| {
        let cancel = Default::default();
        in_time(probe_of(tools, &project, &item, &cancel)).await
    };
    let known = ask(&nothing).await.unwrap();
    assert_eq!(known, look(&file).await.unwrap());
    assert_eq!(known.frames(30.0), Some(60));

    // The cache may be deleted at any time.
    std::fs::remove_file(film.cached("probe2.json")).unwrap();
    assert!(ask(&nothing).await.is_err());
    assert_eq!(ask(&tools()).await.unwrap(), known);
    assert_eq!(ask(&nothing).await.unwrap(), known);

    // Another file in its place is looked into anew.
    let source = "-f lavfi -i testsrc2=s=320x180:r=30:d=1";
    ffmpeg(&format!("{source} {H264}"), &project.join(&item.file));
    assert_eq!(ask(&tools()).await.unwrap().frames(30.0), Some(30));
}

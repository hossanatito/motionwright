//! Files that name other files or addresses. Those must never be opened.

mod common;

use std::ffi::OsString;
use std::net::TcpListener;
use std::path::Path;
use std::process::Command;

use common::{Film, ffmpeg, in_time, tools};
use mw_media::{input_arguments, probe};

const SECRET: &str = "-f lavfi -i testsrc2=s=64x36:r=30:d=1 -c:v libx264 -pix_fmt yuv420p";

/// Whether FFmpeg, called with these options before the input, gets a picture out of a file. It
/// shows that the file really does lead elsewhere, or a test here would prove nothing.
fn unguarded(options: &[&str], file: &Path) -> bool {
    let mut input: Vec<OsString> = options.iter().map(OsString::from).collect();
    input.extend(["-i".into(), file.into()]);
    gives_a_picture(&input, Path::new("."))
}

/// Whether FFmpeg, working in this folder, gets a picture out of this input.
fn gives_a_picture(input: &[OsString], folder: &Path) -> bool {
    let output = Command::new(tools().ffmpeg)
        .current_dir(folder)
        .args(["-v", "error", "-nostdin"])
        .args(input)
        .args(["-frames:v", "1", "-f", "rawvideo", "-"])
        .output()
        .unwrap();
    output.stdout.len() > 1000
}

async fn is_refused(file: &Path) {
    let refused = in_time(probe(&tools(), file, &Default::default())).await;
    assert_eq!(
        refused.unwrap_err().to_string(),
        "MotionWright cannot read this kind of file.",
        "{}",
        file.display()
    );
    let (_place, film) = Film::new();
    film.import(file).await.unwrap_err();
    assert_eq!((film.media(), film.cache()), (vec![], vec![]));
}

#[tokio::test]
async fn a_list_of_other_files_is_refused_whatever_it_is_called() {
    let folder = tempfile::tempdir().unwrap();
    let secret = folder.path().join("secret.ts");
    ffmpeg(SECRET, &secret);
    let playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nsecret.ts\n#EXT-X-ENDLIST\n";
    let concat = "ffconcat version 1.0\nfile secret.ts\n";
    for (kind, text) in [("hls", playlist), ("concat", concat)] {
        for name in ["list.mp4", "list.m3u8", "list.png", "list.txt"] {
            let file = folder.path().join(name);
            std::fs::write(&file, text).unwrap();
            let options = ["-allowed_extensions", "ALL"];
            let options = if kind == "hls" { &options[..] } else { &[] };
            if name == "list.m3u8" || kind == "concat" {
                let options = [&["-f", kind][..], options].concat();
                assert!(unguarded(&options, &file), "{kind} leads nowhere");
            }
            is_refused(&file).await;
        }
    }
}

#[tokio::test]
async fn nothing_is_fetched_from_an_address_in_a_file() {
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    server.set_nonblocking(true).unwrap();
    let address = server.local_addr().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("holiday.mp4");
    let playlist = format!(
        "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nhttp://{address}/x.ts\n#EXT-X-ENDLIST\n"
    );
    let dash = format!(
        "<?xml version=\"1.0\"?><MPD xmlns=\"urn:mpeg:dash:schema:mpd:2011\"><BaseURL>\
         http://{address}/</BaseURL></MPD>"
    );
    let asx =
        format!("<asx version=\"3.0\"><entry><ref href=\"http://{address}/\"/></entry></asx>");
    for text in [playlist, dash, asx] {
        std::fs::write(&file, text).unwrap();
        is_refused(&file).await;
    }
    assert!(server.accept().is_err(), "somebody has called");
}

/// A box of an MP4 or MOV file with what is in it.
fn boxed(name: &[u8], content: &[u8]) -> Vec<u8> {
    let mut all = (content.len() as u32 + 8).to_be_bytes().to_vec();
    all.extend(name);
    all.extend(content);
    all
}

/// Replaces the table that says in which file a track's pictures lie, `dref`, in all the boxes
/// around it.
fn with_reference(content: &[u8], reference: &[u8]) -> Vec<u8> {
    let mut all = Vec::new();
    let mut rest = content;
    while rest.len() >= 8 {
        let size = u32::from_be_bytes(rest[..4].try_into().unwrap()) as usize;
        let (this, after) = rest.split_at(size);
        let name = &this[4..8];
        all.extend(match name {
            b"moov" | b"trak" | b"mdia" | b"minf" | b"dinf" => {
                boxed(name, &with_reference(&this[8..], reference))
            }
            b"dref" => boxed(name, &[&[0, 0, 0, 0, 0, 0, 0, 1][..], reference].concat()),
            _ => this.to_vec(),
        });
        rest = after;
    }
    all
}

/// What old Macs wrote into a film whose pictures lie in another file: an `alis` box.
fn alias(name: &str) -> Vec<u8> {
    // A text with its length before it, in a field of a fixed size.
    let field = |text: &str, room: usize| {
        let mut field = vec![text.len() as u8];
        field.extend(text.as_bytes());
        field.resize(room + 1, 0);
        field
    };
    let mut content = vec![0; 4 + 10];
    content.extend(field("Disk", 27));
    content.extend([0; 12]);
    content.extend(field(name, 63));
    content.extend([0; 16]);
    // One level up from here and one down again: the same folder.
    content.extend([0, 1, 0, 1]);
    content.extend([0; 16]);
    // The path.
    let path = format!("Disk:{name}");
    content.extend([0, 2]);
    content.extend((path.len() as u16).to_be_bytes());
    content.extend(path.as_bytes());
    content.extend(vec![0; path.len() % 2]);
    content.extend([0xff, 0xff, 0, 0]);
    boxed(b"alis", &content)
}

/// A film whose pictures lie in `secret.mov` beside it, as soon as FFmpeg follows such references.
fn reference_film(folder: &Path) {
    std::fs::create_dir_all(folder).unwrap();
    let secret = folder.join("secret.mov");
    ffmpeg(SECRET, &secret);
    let film = std::fs::read(&secret).unwrap();
    let film = with_reference(&film, &alias("secret.mov"));
    std::fs::write(folder.join("film.mov"), film).unwrap();
}

/// What the app gives FFmpeg for a file, but FFmpeg may follow references. It does not by itself.
fn following_references(file: &Path) -> Vec<OsString> {
    let mut input = vec!["-enable_drefs".into(), "1".into()];
    input.extend(input_arguments(file, None));
    input
}

#[tokio::test]
async fn a_film_whose_pictures_lie_in_another_file_is_refused() {
    let folder = tempfile::tempdir().unwrap();
    reference_film(&folder.path().join("media"));
    // As the app makes the path of a file in a project. Also on Windows it has a `/` then, and
    // that is the only thing by which FFmpeg knows the folder of the film: without one it never
    // gets to the other file.
    let file = folder.path().join("media/film.mov");
    assert!(
        gives_a_picture(&following_references(&file), Path::new(".")),
        "it leads nowhere"
    );
    is_refused(&file).await;
    // As the user's own system writes the path.
    is_refused(&folder.path().join("media").join("film.mov")).await;
}

/// If a name has no `/`, as is usual on Windows, FFmpeg looks for the other file in the folder in
/// which it works. The `file:` that the app puts before each name keeps it from that: the name of
/// the other file has none, so FFmpeg takes the two to be of different origin.
#[tokio::test]
async fn a_film_does_not_reach_into_the_folder_in_which_ffmpeg_works() {
    let folder = tempfile::tempdir().unwrap();
    let work = folder.path().join("work");
    reference_film(&work);
    let bare = ["-enable_drefs", "1", "-i", "film.mov"].map(OsString::from);
    assert!(gives_a_picture(&bare, &work), "it leads nowhere");
    let as_the_app = following_references(Path::new("film.mov"));
    assert!(!gives_a_picture(&as_the_app, &work));

    // A stranger's film in a folder of its own, where there is no `secret.mov`.
    let elsewhere = folder.path().join("downloads");
    std::fs::create_dir(&elsewhere).unwrap();
    let film = elsewhere.join("film.mov");
    std::fs::copy(work.join("film.mov"), &film).unwrap();
    assert!(!gives_a_picture(&following_references(&film), &work));
    is_refused(&film).await;
}

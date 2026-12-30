//! The addresses with which the window gets the project's files.

#[cfg(windows)]
mod common;

use std::fs::{self, File};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use http::header::{
    ACCEPT_RANGES, ACCESS_CONTROL_ALLOW_ORIGIN, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE,
    HeaderName, ORIGIN, RANGE,
};
use http::{Method, Request, Response, StatusCode};
use mw_media::{address_of, answer};
use mw_project::ProjectId;
use tempfile::TempDir;

const MB: u64 = 1024 * 1024;

struct Place {
    _folder: TempDir,
    project: PathBuf,
    id: ProjectId,
}

fn id(last: u8) -> ProjectId {
    let id = format!("\"00000000-0000-4000-8000-0000000000{last:02x}\"");
    serde_json::from_str(&id).unwrap()
}

impl Place {
    fn new() -> Place {
        let folder = tempfile::tempdir().unwrap();
        let project = folder.path().join("My film");
        for inside in [
            "media",
            ".motionwright/cache/media",
            ".motionwright/history",
        ] {
            fs::create_dir_all(project.join(inside)).unwrap();
        }
        fs::write(project.join("motionwright.json"), "secret").unwrap();
        fs::write(folder.path().join("outside.png"), "secret").unwrap();
        Place {
            _folder: folder,
            project,
            id: id(1),
        }
    }

    fn write(&self, file: &str, content: &[u8]) {
        fs::write(self.project.join(file), content).unwrap();
    }

    fn send(&self, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
        answer(Some((self.id, &self.project)), &request)
    }

    /// Asks for the path as it is written here.
    fn raw(&self, path: &str) -> Response<Vec<u8>> {
        let address = format!("mwmedia://localhost{path}");
        self.send(Request::get(address).body(Vec::new()).unwrap())
    }

    fn get(&self, file: &str, range: Option<&str>) -> Response<Vec<u8>> {
        let mut request = Request::get(asked(&address_of(self.id, file, None)));
        if let Some(range) = range {
            request = request.header(RANGE, range);
        }
        self.send(request.body(Vec::new()).unwrap())
    }
}

/// An address as the app gets it. On Windows the window has it in another form.
fn asked(address: &str) -> String {
    address.replace("http://mwmedia.", "mwmedia://")
}

fn header(response: &Response<Vec<u8>>, name: HeaderName) -> &str {
    let value = response.headers().get(name);
    value.map_or("", |value| value.to_str().unwrap())
}

#[test]
fn a_file_comes_whole_or_in_pieces() {
    let place = Place::new();
    place.write("media/a.png", b"\x89PNG345678");
    let whole = place.get("media/a.png", None);
    assert_eq!(
        (whole.status(), &**whole.body()),
        (StatusCode::OK, &b"\x89PNG345678"[..])
    );
    assert_eq!(header(&whole, CONTENT_TYPE), "image/png");
    assert_eq!(header(&whole, ACCEPT_RANGES), "bytes");
    assert_eq!(header(&whole, CONTENT_LENGTH), "10");

    for (range, body, told) in [
        ("bytes=4-6", "345", "bytes 4-6/10"),
        ("bytes=4-", "345678", "bytes 4-9/10"),
        ("bytes=-2", "78", "bytes 8-9/10"),
        ("bytes=8-99999999999999999999999", "78", "bytes 8-9/10"),
    ] {
        let piece = place.get("media/a.png", Some(range));
        assert_eq!(piece.status(), StatusCode::PARTIAL_CONTENT, "{range}");
        assert_eq!(piece.body(), body.as_bytes(), "{range}");
        assert_eq!(header(&piece, CONTENT_RANGE), told);
        assert_eq!(header(&piece, CONTENT_LENGTH), body.len().to_string());
    }
    for range in ["bytes=10-", "bytes=99999999999999999999999-", "bytes=-0"] {
        let nothing = place.get("media/a.png", Some(range));
        assert_eq!(
            nothing.status(),
            StatusCode::RANGE_NOT_SATISFIABLE,
            "{range}"
        );
        assert_eq!(header(&nothing, CONTENT_RANGE), "bytes */10");
        assert!(nothing.body().is_empty());
    }
    // What is no range counts as not asked.
    for range in [
        "bytes=6-4",
        "bytes=a-b",
        "bytes=-",
        "pages=1-2",
        "bytes=0-1,4-5",
        "",
    ] {
        let whole = place.get("media/a.png", Some(range));
        assert_eq!(
            (whole.status(), whole.body().len()),
            (StatusCode::OK, 10),
            "{range}"
        );
    }
    let address = asked(&address_of(place.id, "media/a.png", None));
    let head = Request::head(&address).body(Vec::new()).unwrap();
    let head = place.send(head);
    assert_eq!((head.status(), head.body().len()), (StatusCode::OK, 0));
    assert_eq!(header(&head, CONTENT_LENGTH), "10");
    let post = Request::post(&address).body(Vec::new()).unwrap();
    assert_eq!(place.send(post).status(), StatusCode::METHOD_NOT_ALLOWED);
    place.write("media/empty.wav", b"");
    assert_eq!(place.get("media/empty.wav", None).status(), StatusCode::OK);
    let empty = place.get("media/empty.wav", Some("bytes=0-"));
    assert_eq!(empty.status(), StatusCode::RANGE_NOT_SATISFIABLE);
}

/// The holes in the file take no room on the disk.
fn sparse(path: &Path, size: u64) -> File {
    let file = File::create(path).unwrap();
    if cfg!(windows) {
        let mut command = std::process::Command::new("fsutil");
        let marked = command.args(["sparse", "setflag"]).arg(path).status();
        assert!(
            marked.unwrap().success(),
            "the file could not be made sparse"
        );
    }
    file.set_len(size).unwrap();
    file
}

#[test]
fn a_file_of_6_gb_is_read_in_small_pieces() {
    let place = Place::new();
    let size = 6 * 1024 * MB;
    let mut file = sparse(&place.project.join("media/long.mp4"), size);
    file.write_all(b"\0\0\0\x18ftypisom").unwrap();
    file.seek(SeekFrom::Start(5 * 1024 * MB)).unwrap();
    file.write_all(b"in the middle").unwrap();
    file.seek(SeekFrom::Start(size - 7)).unwrap();
    file.write_all(b"the end").unwrap();
    drop(file);

    // As a browser begins.
    let first = place.get("media/long.mp4", Some("bytes=0-"));
    assert_eq!(first.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(first.body().len() as u64, 4 * MB);
    assert_eq!(header(&first, CONTENT_TYPE), "video/mp4");
    let told = format!("bytes 0-{}/{size}", 4 * MB - 1);
    assert_eq!(header(&first, CONTENT_RANGE), told);

    let middle = 5 * 1024 * MB;
    let range = format!("bytes={middle}-{}", middle + 12);
    let piece = place.get("media/long.mp4", Some(&range));
    assert_eq!(piece.body(), b"in the middle");
    let end = place.get("media/long.mp4", Some("bytes=-7"));
    assert_eq!(end.body(), b"the end");

    // As a whole it would fill the memory.
    let whole = place.get("media/long.mp4", None);
    assert_eq!(whole.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    let head = Request::head(asked(&address_of(place.id, "media/long.mp4", None)));
    let head = place.send(head.body(Vec::new()).unwrap());
    assert_eq!(header(&head, CONTENT_LENGTH), size.to_string());
}

#[test]
fn only_files_of_the_open_project_are_given() {
    let place = Place::new();
    place.write("media/a.png", b"\x89PNG");
    place.write(".motionwright/cache/media/b.wav", b"RIFF0000WAVE");
    place.write(".motionwright/cache/media/c.part", b"half");
    place.write(".motionwright/cache/media/d.json", b"{}");
    place.write(".motionwright/history/journal.jsonl", b"secret");
    fs::create_dir(place.project.join("media/folder")).unwrap();
    let mine = place.id.0;
    assert_eq!(place.raw(&format!("/{mine}/media/a.png")).status(), 200);
    assert_eq!(
        place.raw(&format!("/{mine}/media/%61.png?v=1")).status(),
        200
    );
    // Only in the cache an ending says that a file is not for the window.
    for name in ["x.mp4.part", "x.json", "x.content", "x.as-it-is"] {
        place.write(&format!("media/{name}"), b"\0\0\0\x18ftypisom");
        let video = place.get(&format!("media/{name}"), None);
        assert_eq!(header(&video, CONTENT_TYPE), "video/mp4", "{name}");
    }
    let sound = place.raw(&format!("/{mine}/.motionwright/cache/media/b.wav"));
    assert_eq!(
        (sound.status().as_u16(), header(&sound, CONTENT_TYPE)),
        (200, "audio/wav")
    );

    let outside = place.project.parent().unwrap().join("outside.png");
    let outside = outside.to_str().unwrap().replace('\\', "/");
    let encoded = outside.replace('/', "%2F").replace(':', "%3A");
    let refused = [
        "motionwright.json".to_owned(),
        "media".into(),
        "media/".into(),
        "media/folder".into(),
        "media/gone.png".into(),
        "mediaX/a.png".into(),
        ".motionwright/history/journal.jsonl".into(),
        ".motionwright/cache/media/c.part".into(),
        ".motionwright/cache/media/d.json".into(),
        // Out of the folder, in each way of writing it.
        "media/../motionwright.json".into(),
        "media/../../outside.png".into(),
        "media/./a.png".into(),
        "media//a.png".into(),
        "media/%2e%2e/motionwright.json".into(),
        "media/%2E%2E/%2E%2E/outside.png".into(),
        "media%2f..%2fmotionwright.json".into(),
        "media/..%2fmotionwright.json".into(),
        "media/..%5cmotionwright.json".into(),
        "media%5c..%5cmotionwright.json".into(),
        "media/%252e%252e/motionwright.json".into(),
        ".motionwright/cache/../history/journal.jsonl".into(),
        ".motionwright/cache/%2e%2e/history/journal.jsonl".into(),
        "media/a.png%00".into(),
        "media/a.png::$DATA".into(),
        "media/a.png%3A%3A$DATA".into(),
        "media/%ff.png".into(),
        // A full path.
        outside.clone(),
        encoded.clone(),
        format!("media/{outside}"),
        format!("media/{encoded}"),
    ];
    for path in refused {
        for path in [format!("/{mine}/{path}"), format!("/{path}")] {
            let Ok(uri) = format!("mwmedia://localhost{path}").parse::<http::Uri>() else {
                continue;
            };
            let response = place.send(Request::get(uri).body(Vec::new()).unwrap());
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
            assert!(response.body().is_empty(), "{path}");
        }
    }
    // A late request of the project that was open before, and no open project.
    let late = address_of(id(2), "media/a.png", None);
    let late = Request::get(asked(&late)).body(Vec::new()).unwrap();
    assert_eq!(place.send(late).status(), StatusCode::NOT_FOUND);
    let request = Request::get(asked(&address_of(place.id, "media/a.png", None)));
    let nobody = answer(None, &request.body(Vec::new()).unwrap());
    assert_eq!(nobody.status(), StatusCode::NOT_FOUND);
}

/// On Windows the browser asks the app for all that begins with `http://mwmedia.`, and a graphic's
/// frame may go to some of it.
#[test]
fn only_the_plain_name_gets_an_answer() {
    let place = Place::new();
    place.write("media/a.png", b"\x89PNG");
    let path = format!("/{}/media/a.png", place.id.0);
    assert_eq!(place.raw(&path).status(), StatusCode::OK);
    for name in [
        "localhost:50123",
        "localhost:80",
        "localhost:",
        "localhost.",
        "x.localhost",
        "x.localhost:50123",
        "me@localhost",
        "LOCALHOST",
        "127.0.0.1",
        "mwmedia.localhost",
        "localhost.example.com",
    ] {
        for method in [Method::GET, Method::HEAD, Method::OPTIONS] {
            let request = Request::builder()
                .method(method)
                .uri(format!("mwmedia://{name}{path}"))
                .header(ORIGIN, "http://tauri.localhost");
            let response = place.send(request.body(Vec::new()).unwrap());
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{name}");
            assert!(response.body().is_empty(), "{name}");
            assert!(response.headers().is_empty(), "{name}");
        }
    }
    let nameless = Request::get(path).body(Vec::new()).unwrap();
    assert_eq!(place.send(nameless).status(), StatusCode::FORBIDDEN);
}

#[cfg(unix)]
#[test]
fn links_do_not_lead_out_of_the_project() {
    let place = Place::new();
    let outside = place.project.parent().unwrap();
    let link = |from: &Path, to: &str| {
        std::os::unix::fs::symlink(from, place.project.join(to)).unwrap();
    };
    link(&outside.join("outside.png"), "media/a.png");
    link(outside, "media/folder");
    link(&place.project.join("motionwright.json"), "media/b.png");
    for file in ["media/a.png", "media/folder/outside.png", "media/b.png"] {
        let refused = place.get(file, None);
        assert_eq!(refused.status(), StatusCode::NOT_FOUND, "{file}");
    }
    fs::remove_dir_all(place.project.join("media")).unwrap();
    link(outside, "media");
    let refused = place.get("media/outside.png", None);
    assert_eq!(refused.status(), StatusCode::NOT_FOUND);
}

/// What Windows has for links that need no special rights.
#[cfg(windows)]
#[test]
fn junctions_do_not_lead_out_of_the_project() {
    let place = Place::new();
    let outside = place.project.parent().unwrap().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("a.png"), b"\x89PNG").unwrap();
    for folder in ["media", ".motionwright/cache/media"] {
        fs::remove_dir(place.project.join(folder)).unwrap();
        common::junction(&place.project.join(folder), &outside);
        let refused = place.get(&format!("{folder}/a.png"), None);
        assert_eq!(refused.status(), StatusCode::NOT_FOUND, "{folder}");
    }
    fs::remove_dir(place.project.join("media")).unwrap();
    fs::create_dir(place.project.join("media")).unwrap();
    common::junction(&place.project.join("media/inner"), &outside);
    let refused = place.get("media/inner/a.png", None);
    assert_eq!(refused.status(), StatusCode::NOT_FOUND);
}

#[test]
fn strange_names_are_found_by_their_address() {
    let place = Place::new();
    let mut names = vec![
        "100%.png",
        "a b+c&d=e#f;.png",
        "Zoë 🎬 שלום.png",
        "%41.png",
        "[x]'{}.png",
    ];
    if cfg!(unix) {
        names.push("what?.png");
    }
    for name in names {
        let file = format!("media/{name}");
        place.write(&file, b"\x89PNG");
        assert_eq!(place.get(&file, None).status(), StatusCode::OK, "{name}");
    }
}

/// A page that was imported as a picture must not run as a page of the app.
#[test]
fn what_a_file_is_told_to_be_goes_by_its_content() {
    let place = Place::new();
    for (file, content, kind) in [
        (
            "media/a.png",
            &b"<html><script>1</script>"[..],
            "application/octet-stream",
        ),
        ("media/b.html", b"\xff\xd8\xff\xe0", "image/jpeg"),
        ("media/c", b"RIFF0000WEBP", "image/webp"),
        (
            "media/d.svg",
            b"<svg xmlns=\"\"/>",
            "application/octet-stream",
        ),
        ("media/e.mov", b"\0\0\0\x08wide\0\0\0\0mdat", "video/mp4"),
    ] {
        place.write(file, content);
        let response = place.get(file, None);
        assert_eq!(header(&response, CONTENT_TYPE), kind, "{file}");
        assert_eq!(response.headers()["x-content-type-options"], "nosniff");
    }
}

#[test]
fn only_scripts_of_the_window_may_read() {
    let place = Place::new();
    place.write("media/a.png", b"\x89PNG");
    let from = |origin: &str, method: Method| {
        let request = Request::builder().method(method).header(ORIGIN, origin);
        let request = request.uri(asked(&address_of(place.id, "media/a.png", None)));
        let response = place.send(request.body(Vec::new()).unwrap());
        header(&response, ACCESS_CONTROL_ALLOW_ORIGIN).to_owned()
    };
    for window in [
        "http://tauri.localhost",
        "tauri://localhost",
        "http://localhost:1420",
    ] {
        assert_eq!(from(window, Method::GET), window);
        assert_eq!(from(window, Method::OPTIONS), window);
    }
    // A graphic's preview has the origin `null`.
    for other in [
        "null",
        "http://127.0.0.1:4000",
        "http://tauri.localhost.example",
    ] {
        assert_eq!(from(other, Method::GET), "");
    }
}

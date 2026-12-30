//! The `mwmedia` address scheme, with which the window gets the open project's files in pieces.
//!
//! An address is `<origin>/<project id>/media/clip.mp4?v=<stamp>` or
//! `<origin>/<project id>/.motionwright/cache/media/<name>`. The id keeps a late request of one
//! project from getting a file of the next, and the stamp keeps the browser from showing the old
//! picture of a changed file.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use http::header::{
    ACCEPT_RANGES, ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS,
    ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_EXPOSE_HEADERS, ALLOW, CACHE_CONTROL,
    CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, HeaderValue, ORIGIN, RANGE, VARY,
    X_CONTENT_TYPE_OPTIONS,
};
use http::{Method, Request, Response, StatusCode};
use mw_project::ProjectId;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};

use crate::cache::CACHE;

/// The name that the app registers.
pub const SCHEME: &str = "mwmedia";

/// What addresses begin with. Windows' browser knows no schemes of an app's own, so Tauri gives
/// them this form there.
const BASE: &str = if cfg!(windows) {
    "http://mwmedia.localhost"
} else {
    "mwmedia://localhost"
};

/// Where the app's window is loaded from: on Windows, elsewhere, and while developing. Only it may
/// read files with a script. A graphic's preview has another origin.
const WINDOW: [&str; 3] = [
    "http://tauri.localhost",
    "tauri://localhost",
    "http://localhost:1420",
];

/// The longest piece of a file in one answer, because an answer is held in memory as a whole. The
/// browser then asks for the next one. 10 seconds of a WAV file made here fit in it.
const LONGEST_PIECE: u64 = 4 * 1024 * 1024;
/// The largest file that is given to somebody who does not ask for a piece, such as a picture.
const LARGEST_WHOLE: u64 = 256 * 1024 * 1024;

/// What a path keeps as it is.
const KEPT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'/')
    .remove(b'.')
    .remove(b'-')
    .remove(b'_');

/// The address of a file of a project. `file` is its path from the project's folder, with `/`
/// separators, under `media/` or `.motionwright/cache/`. `version` has to change when the content
/// does, unless the name does so itself.
pub fn address_of(project: ProjectId, file: &str, version: Option<&str>) -> String {
    let file = utf8_percent_encode(file, KEPT);
    let version = version.map(|version| format!("?v={version}"));
    format!("{BASE}/{}/{file}{}", project.0, version.unwrap_or_default())
}

/// Answers a request for a file. `open` is the open project: its id and its folder. It reads from
/// the disk, so it is not for the window's thread.
pub fn answer(open: Option<(ProjectId, &Path)>, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    if !is_plain(request) {
        return empty(StatusCode::FORBIDDEN);
    }
    let mut response = match request.method() {
        &Method::GET | &Method::HEAD => file_answer(open, request),
        &Method::OPTIONS => empty(StatusCode::NO_CONTENT),
        _ => empty(StatusCode::METHOD_NOT_ALLOWED),
    };
    let headers = response.headers_mut();
    headers.insert(ALLOW, HeaderValue::from_static("GET, HEAD, OPTIONS"));
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(VARY, HeaderValue::from_static("Origin"));
    let origin = request.headers().get(ORIGIN);
    if let Some(origin) = origin.filter(|origin| WINDOW.iter().any(|window| origin == window)) {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
        let methods = HeaderValue::from_static("GET, HEAD");
        headers.insert(ACCESS_CONTROL_ALLOW_METHODS, methods);
        let range = HeaderValue::from_static("Range");
        headers.insert(ACCESS_CONTROL_ALLOW_HEADERS, range);
        let told = HeaderValue::from_static("Content-Range, Accept-Ranges, Content-Length");
        headers.insert(ACCESS_CONTROL_EXPOSE_HEADERS, told);
    }
    response
}

/// Whether the address has the plain name, `mwmedia://localhost`. On Windows the browser asks the app
/// for everything that begins with `http://mwmedia.`, so also for `mwmedia.localhost:50123`, which
/// looks to it like one of the previews' addresses. No address of ours has such a name.
fn is_plain(request: &Request<Vec<u8>>) -> bool {
    let name = request.uri().authority();
    name.is_some_and(|name| name.as_str() == "localhost")
}

fn empty(status: StatusCode) -> Response<Vec<u8>> {
    let mut response = Response::new(Vec::new());
    *response.status_mut() = status;
    response
}

fn file_answer(open: Option<(ProjectId, &Path)>, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let Some(path) = open.and_then(|open| find(open, request.uri().path())) else {
        return empty(StatusCode::NOT_FOUND);
    };
    match read(&path, request) {
        Ok(response) => response,
        Err(error) => {
            log::warn!("A file could not be read for the window: {error}");
            empty(StatusCode::NOT_FOUND)
        }
    }
}

/// The file that an address means, if it is one that may be served.
fn find((id, project): (ProjectId, &Path), path: &str) -> Option<PathBuf> {
    let (first, path) = path.strip_prefix('/')?.split_once('/')?;
    if first != id.0.to_string() {
        return None;
    }
    let path = percent_decode_str(path).decode_utf8().ok()?;
    let place = ["media", CACHE].into_iter().find(|place| {
        let inside = path.strip_prefix(place);
        inside.is_some_and(|inside| inside.len() > 1 && inside.starts_with('/'))
    })?;
    // On Windows a backslash separates too, and a colon leads to another drive or into what
    // hides behind a file.
    let is_plain = |part: &str| {
        let is_forbidden = |letter: char| letter.is_control() || r#"\:"#.contains(letter);
        !matches!(part, "" | "." | "..") && !part.contains(is_forbidden)
    };
    if !path.split('/').all(is_plain) {
        return None;
    }
    let is_cache = place == CACHE;
    // Links are followed here, and may not lead out.
    let place = project.join(place).canonicalize().ok()?;
    let file = project.join(&*path).canonicalize().ok()?;
    let is_inside = place.starts_with(project.canonicalize().ok()?) && file.starts_with(place);
    // What is still being written, and notes that are for this app alone. A file of the user may
    // have any ending.
    let ending = file.extension().and_then(|end| end.to_str());
    let is_ours = is_cache && matches!(ending, Some("part" | "content" | "json" | "as-it-is"));
    (is_inside && !is_ours && file.is_file()).then_some(file)
}

fn read(path: &Path, request: &Request<Vec<u8>>) -> io::Result<Response<Vec<u8>>> {
    let mut file = File::open(path)?;
    let size = file.metadata()?.len();
    let mut start = Vec::new();
    (&mut file).take(16).read_to_end(&mut start)?;
    let asked = request.headers().get(RANGE);
    let asked = asked.and_then(|range| wanted(range.to_str().ok()?, size));
    let is_head = request.method() == Method::HEAD;

    let (status, first, length) = match asked {
        Some(Some((first, last))) => {
            let length = (last - first + 1).min(LONGEST_PIECE);
            (StatusCode::PARTIAL_CONTENT, first, length)
        }
        None if size <= LARGEST_WHOLE || is_head => (StatusCode::OK, 0, size),
        // There is nothing at that place, or it would be too much for the memory.
        _ => {
            let mut response = empty(StatusCode::RANGE_NOT_SATISFIABLE);
            let range = header(&format!("bytes */{size}"));
            response.headers_mut().insert(CONTENT_RANGE, range);
            return Ok(response);
        }
    };
    let mut body = Vec::new();
    if !is_head {
        file.seek(SeekFrom::Start(first))?;
        // Both limits are far below what memory can be addressed.
        body.reserve_exact(length as usize);
        file.take(length).read_to_end(&mut body)?;
        if body.len() as u64 != length {
            // It has become shorter in this moment.
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
    }
    let mut response = Response::new(body);
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(kind_of(&start)));
    headers.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    headers.insert(CONTENT_LENGTH, length.into());
    // Large files are on this computer already, and need no second copy in the browser.
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if status == StatusCode::PARTIAL_CONTENT {
        let range = header(&format!("bytes {first}-{}/{size}", first + length - 1));
        headers.insert(CONTENT_RANGE, range);
    }
    Ok(response)
}

/// For text of digits and letters only.
fn header(text: &str) -> HeaderValue {
    HeaderValue::from_str(text).unwrap_or(HeaderValue::from_static(""))
}

/// The first and the last byte that a `Range` header asks for. The inner `None` means that there
/// is nothing there. What is not understood, such as several pieces at once, counts as not
/// asked, as HTTP allows.
fn wanted(range: &str, size: u64) -> Option<Option<(u64, u64)>> {
    let (first, last) = range.trim().strip_prefix("bytes=")?.split_once('-')?;
    let number = |text: &str| {
        let is_number = !text.is_empty() && text.bytes().all(|digit| digit.is_ascii_digit());
        // One that is too large for `u64` lies behind the end of any file.
        is_number.then(|| text.parse().unwrap_or(u64::MAX))
    };
    let (first, last) = match (number(first), number(last)) {
        (Some(first), Some(last)) if first <= last => (first, last),
        (Some(first), None) if last.is_empty() => (first, u64::MAX),
        // The last so many bytes.
        (None, Some(count)) if first.is_empty() => {
            if count == 0 {
                return Some(None);
            }
            (size.saturating_sub(count), u64::MAX)
        }
        _ => return None,
    };
    Some((first < size).then(|| (first, last.min(size - 1))))
}

/// By how the file begins, whatever its name says. A page or a script is never told as such.
fn kind_of(start: &[u8]) -> &'static str {
    let has = |at: usize, bytes: &[u8]| start.get(at..).is_some_and(|rest| rest.starts_with(bytes));
    if has(0, b"\x89PNG") {
        "image/png"
    } else if has(0, b"\xff\xd8\xff") {
        "image/jpeg"
    } else if has(0, b"RIFF") && has(8, b"WEBP") {
        "image/webp"
    } else if has(0, b"BM") {
        "image/bmp"
    } else if (has(0, b"RIFF") || has(0, b"RF64")) && has(8, b"WAVE") {
        "audio/wav"
    } else if has(0, b"\x1a\x45\xdf\xa3") {
        "video/webm"
    } else if [&b"ftyp"[..], b"moov", b"mdat", b"wide", b"free", b"skip"]
        .iter()
        .any(|name| has(4, name))
    {
        "video/mp4"
    } else {
        "application/octet-stream"
    }
}

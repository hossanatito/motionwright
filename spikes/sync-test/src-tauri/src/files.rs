//! Serves a folder to the window through a scheme of the app's own, in parts when asked, because
//! video elements fetch the part they need when they seek.

use std::fs::File;
use std::io::{Read, Result, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use serde::Serialize;
use tauri::http::{Request, Response, StatusCode, header};

/// What a graphic's page may load. The same text as `PREVIEW_POLICY` in `tools/check-preview.mjs`;
/// a test keeps the two equal.
pub const PREVIEW_POLICY: &str = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; img-src 'self' data:";

/// The most sent in one answer to a request for part of a file. The player asks for more itself.
const LARGEST_PART: u64 = 1024 * 1024;

/// Answers a request for a file in `folder`, or anything below it, and for nothing else.
pub fn serve(folder: &Path, request: &Request<Vec<u8>>, policy: Option<&str>) -> Response<Vec<u8>> {
    let range = request
        .headers()
        .get(header::RANGE)
        .and_then(|range| range.to_str().ok());
    let mut response = match locate(folder, request.uri().path()) {
        Some(file) => answer(&file, range).unwrap_or_else(|_| empty(StatusCode::NOT_FOUND)),
        None => empty(StatusCode::NOT_FOUND),
    };
    let headers = response.headers_mut();
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        "*".parse().expect("a fixed header"),
    );
    if let Some(policy) = policy {
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            policy.parse().expect("a fixed policy"),
        );
    }
    response
}

/// How the requests for one file were answered.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Answered {
    file: String,
    count: u32,
    /// From the request until the answer was handed over, at worst.
    slowest_ms: u64,
    /// From the request until the window's thread had time for the next thing.
    slowest_window_ms: u64,
}

/// The answers given since somebody last asked.
#[derive(Default)]
pub struct Answers(Mutex<Vec<Answered>>);

impl Answers {
    fn change(&self, file: &str, change: impl FnOnce(&mut Answered)) {
        let mut answers = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let place = answers.iter().position(|one| one.file == file);
        let place = place.unwrap_or_else(|| {
            answers.push(Answered {
                file: file.to_owned(),
                count: 0,
                slowest_ms: 0,
                slowest_window_ms: 0,
            });
            answers.len() - 1
        });
        change(&mut answers[place]);
    }

    pub fn answered(&self, file: &str, after: Duration) {
        self.change(file, |one| {
            one.count += 1;
            one.slowest_ms = one.slowest_ms.max(after.as_millis() as u64);
        });
    }

    pub fn window_had_time(&self, file: &str, after: Duration) {
        self.change(file, |one| {
            one.slowest_window_ms = one.slowest_window_ms.max(after.as_millis() as u64);
        });
    }

    /// Gives what was noted, and starts again from nothing.
    pub fn take(&self) -> Vec<Answered> {
        std::mem::take(&mut *self.0.lock().unwrap_or_else(PoisonError::into_inner))
    }
}

/// The file an address names. Only plain names are followed, so nothing outside `folder` can be.
fn locate(folder: &Path, address: &str) -> Option<PathBuf> {
    let name = Path::new(address.strip_prefix('/')?);
    let plain = name
        .components()
        .all(|part| matches!(part, Component::Normal(_)));
    let file = folder.join(name);
    (plain && !address.contains(['\\', ':', '%']) && file.is_file()).then_some(file)
}

fn answer(path: &Path, range: Option<&str>) -> Result<Response<Vec<u8>>> {
    let mut file = File::open(path)?;
    let length = file.metadata()?.len();
    let response = Response::builder()
        .header(header::CONTENT_TYPE, content_type(path))
        .header(header::ACCEPT_RANGES, "bytes");

    let Some((from, to)) = range.and_then(parse_range) else {
        let mut body = Vec::new();
        file.read_to_end(&mut body)?;
        return Ok(response
            .header(header::CONTENT_LENGTH, body.len())
            .body(body)
            .expect("fixed headers"));
    };
    if from >= length {
        return Ok(response
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, format!("bytes */{length}"))
            .body(Vec::new())
            .expect("fixed headers"));
    }
    let to = to
        .unwrap_or(u64::MAX)
        .min(from.saturating_add(LARGEST_PART - 1))
        .min(length - 1);
    let mut body = Vec::new();
    file.seek(SeekFrom::Start(from))?;
    file.take(to - from + 1).read_to_end(&mut body)?;
    Ok(response
        .status(StatusCode::PARTIAL_CONTENT)
        .header(header::CONTENT_RANGE, format!("bytes {from}-{to}/{length}"))
        .header(header::CONTENT_LENGTH, body.len())
        .body(body)
        .expect("fixed headers"))
}

/// Reads `bytes=10-` and `bytes=10-20`, the forms video elements use. Anything else gets the whole
/// file, which is always a correct answer.
fn parse_range(range: &str) -> Option<(u64, Option<u64>)> {
    let (from, to) = range.strip_prefix("bytes=")?.split_once('-')?;
    let from = from.parse().ok()?;
    let to = match to {
        "" => None,
        to => Some(to.parse().ok().filter(|to| *to >= from)?),
    };
    Some((from, to))
}

fn empty(status: StatusCode) -> Response<Vec<u8>> {
    let mut response = Response::new(Vec::new());
    *response.status_mut() = status;
    response
}

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|extension| extension.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("json") => "application/json",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("wav") => "audio/wav",
        Some("png") => "image/png",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::time::Duration;

    use tauri::http::{Request, Response, StatusCode};

    use super::{Answered, Answers, LARGEST_PART, PREVIEW_POLICY, serve};

    #[test]
    fn notes_the_count_and_the_slowest_answer_of_each_file_and_starts_again() {
        let answers = Answers::default();
        for ms in [3, 40, 7] {
            answers.answered("/footage.mp4", Duration::from_millis(ms));
            answers.window_had_time("/footage.mp4", Duration::from_millis(ms + 1));
        }
        answers.answered("/sound.wav", Duration::ZERO);
        let noted = |file: &str, count, slowest_ms, slowest_window_ms| Answered {
            file: file.into(),
            count,
            slowest_ms,
            slowest_window_ms,
        };
        assert_eq!(
            answers.take(),
            [
                noted("/footage.mp4", 3, 40, 41),
                noted("/sound.wav", 1, 0, 0)
            ]
        );
        assert_eq!(answers.take(), []);
    }

    fn ask(address: &str, range: Option<&str>) -> Response<Vec<u8>> {
        let outer = tempfile::tempdir().unwrap();
        let folder = outer.path().join("preview");
        fs::create_dir_all(folder.join("one")).unwrap();
        fs::write(folder.join("one/page.html"), "hello").unwrap();
        fs::write(
            folder.join("film.mp4"),
            vec![7; LARGEST_PART as usize + 100],
        )
        .unwrap();
        fs::write(outer.path().join("secret.txt"), "secret").unwrap();
        let mut request = Request::builder().uri(format!("graphic://localhost{address}"));
        if let Some(range) = range {
            request = request.header("Range", range);
        }
        serve(
            &folder,
            &request.body(Vec::new()).unwrap(),
            Some(PREVIEW_POLICY),
        )
    }

    fn header<'a>(response: &'a Response<Vec<u8>>, name: &str) -> &'a str {
        response.headers()[name].to_str().unwrap()
    }

    #[test]
    fn sends_a_whole_file_with_its_type_and_policy() {
        let response = ask("/one/page.html", None);
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.body(), b"hello");
        assert_eq!(
            header(&response, "content-type"),
            "text/html; charset=utf-8"
        );
        assert_eq!(header(&response, "content-security-policy"), PREVIEW_POLICY);
        assert_eq!(header(&response, "access-control-allow-origin"), "*");
    }

    #[test]
    fn sends_the_asked_part() {
        let response = ask("/one/page.html", Some("bytes=1-3"));
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.body(), b"ell");
        assert_eq!(header(&response, "content-range"), "bytes 1-3/5");
        assert_eq!(header(&response, "content-length"), "3");
    }

    #[test]
    fn sends_a_large_file_in_parts() {
        let length = LARGEST_PART + 100;
        let first = ask("/film.mp4", Some("bytes=0-"));
        assert_eq!(first.body().len() as u64, LARGEST_PART);
        assert_eq!(
            header(&first, "content-range"),
            format!("bytes 0-{}/{length}", LARGEST_PART - 1)
        );
        let last = ask("/film.mp4", Some(&format!("bytes={LARGEST_PART}-")));
        assert_eq!(last.body().len(), 100);
    }

    #[test]
    fn refuses_a_part_past_the_end() {
        let response = ask("/one/page.html", Some("bytes=5-"));
        assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(header(&response, "content-range"), "bytes */5");
    }

    #[test]
    fn serves_nothing_outside_its_folder() {
        for address in [
            "/../secret.txt",
            "/one/../../secret.txt",
            "/%2e%2e/secret.txt",
            "/..%2fsecret.txt",
            "/..\\secret.txt",
            "//etc/passwd",
            "/one",
            "/",
            "/missing.html",
        ] {
            assert_eq!(
                ask(address, None).status(),
                StatusCode::NOT_FOUND,
                "{address}"
            );
        }
    }

    #[test]
    fn the_policy_is_the_one_the_pages_were_checked_with() {
        let source = include_str!("../../tools/check-preview.mjs");
        let list = source
            .split_once("PREVIEW_POLICY = [")
            .and_then(|(_, rest)| rest.split_once("].join(\"; \")"))
            .expect("PREVIEW_POLICY is a list joined with \"; \"")
            .0;
        let policy: Vec<&str> = list.split('"').skip(1).step_by(2).collect();
        assert_eq!(policy.join("; "), PREVIEW_POLICY);
    }
}

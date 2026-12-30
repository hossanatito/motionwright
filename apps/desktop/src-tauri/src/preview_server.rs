//! Serves the live pages of graphics to the window. A graphic is someone else's page, so it gets
//! an address that Tauri does not trust, a policy that lets it load its own files and nothing
//! else, and no file outside its own folder.

use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::fs::{self, File, Metadata};
use std::io::{self, Read, Seek, SeekFrom};
use std::net::{Ipv4Addr, TcpListener};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, PoisonError};
use std::task::{Context, Poll};

use hyper::body::{Body, Bytes, Frame, Incoming, SizeHint};
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use tauri::Config;
use tauri::utils::config::{Csp, CspDirectiveSources};
use tokio::sync::mpsc;
use uuid::Uuid;

/// The policy of `docs/agreements/engine-interface.md`. `'self'` stands for the page's own preview,
/// since each has a host of its own.
const POLICY: &str = "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; \
                      object-src 'none'; base-uri 'self'; form-action 'none'";

/// How many hosts there are for previews. The window's policy names each one, so they are made at
/// the start. A name in that policy that stood for any host would let a graphic's frame go to
/// `tauri.localhost`, `mwmedia.localhost` and `ipc.localhost` at the previews' port, too: on Windows
/// the app itself answers for these inside the browser, whatever the port.
///
/// Every change of a graphic makes a new preview, and `Previews` keeps 24 at most. So some 230 others
/// come before a name is used again. While the user drags a slider that can be half a minute, and the
/// old look may still be on the stage. So the stage takes that page away before it loads another from
/// the same host, and gives its process a second to end. A host where a page hung it never uses
/// again (`Hosts` in `pages.ts`): a graphic that gets one waits for its render, as without a live page.
/// So each graphic that hangs costs one name of 256. The policy has 14 KB with the names.
const NAMES: usize = 256;

/// How much of a file is read at once.
const CHUNK: usize = 256 * 1024;

/// The app's state has one, as `State<'_, Arc<PreviewServer>>`.
pub struct PreviewServer {
    /// If the computer let us have no port, why.
    port: Result<u16, io::ErrorKind>,
    /// The file that keeps the port for the next start.
    last: Option<PathBuf>,
    hosts: Mutex<Hosts>,
}

/// The random names that the hosts of previews have, each in one of the two.
#[derive(Default)]
struct Hosts {
    /// The one that was given up longest ago comes first.
    free: VecDeque<String>,
    used: HashMap<String, Served>,
}

#[derive(Clone)]
struct Served {
    /// What the path begins with. A host comes back one day, and an old address must not.
    key: String,
    folder: PathBuf,
}

/// Where a preview is served, for as long as this exists.
pub struct Address {
    pub url: String,
    name: String,
    server: Arc<PreviewServer>,
}

impl Drop for Address {
    fn drop(&mut self) {
        let mut hosts = self.server.lock();
        hosts.used.remove(&self.name);
        hosts.free.push_back(std::mem::take(&mut self.name));
    }
}

impl PreviewServer {
    /// Takes a free port of this computer. Others on the network cannot reach it. The window has
    /// to know the port, so this comes before the window; `serve` can come later.
    ///
    /// The port is a random one. `serve` writes it to the file `last`, and the next start uses it
    /// again if it is still free. It is one of the arguments of the window's browser, and WebView2
    /// refuses to start with other arguments while the browser of the last run is still ending.
    pub fn new(last: Option<&Path>) -> (Arc<PreviewServer>, Option<TcpListener>) {
        Self::with_port(last, |port| TcpListener::bind((Ipv4Addr::LOCALHOST, port)))
    }

    /// One that got no port.
    #[cfg(test)]
    pub fn without_port() -> Arc<PreviewServer> {
        Self::with_port(None, |_| Err(io::ErrorKind::PermissionDenied.into())).0
    }

    fn with_port(
        last: Option<&Path>,
        bind: impl Fn(u16) -> io::Result<TcpListener>,
    ) -> (Arc<PreviewServer>, Option<TcpListener>) {
        let last_port = last.and_then(|last| fs::read_to_string(last).ok()?.parse().ok());
        let listener = last_port
            .and_then(|port| bind(port).ok())
            .map_or_else(|| bind(0), Ok)
            .and_then(|listener| {
                listener.set_nonblocking(true)?;
                Ok((listener.local_addr()?.port(), listener))
            });
        let (port, listener) = match listener {
            Ok((port, listener)) => (Ok(port), Some(listener)),
            Err(error) => (Err(error.kind()), None),
        };
        let mut hosts = Hosts::default();
        if port.is_ok() {
            hosts.free.extend((0..NAMES).map(|_| random()));
        }
        let last = last.map(Path::to_owned);
        let server = PreviewServer {
            port,
            last,
            hosts: Mutex::new(hosts),
        };
        (Arc::new(server), listener)
    }

    /// Why there is no server, if there is none. `new` cannot log it, because the log starts later.
    pub fn refusal(&self) -> Option<String> {
        let kind = self.port.err()?;
        Some(format!("The preview server got no port: {kind:?}"))
    }

    /// Only an app that goes on running does this. A second one ends before it serves anything.
    fn keep_port(&self) {
        if let (Some(last), Ok(port)) = (&self.last, self.port) {
            // Without the file only a start right after the last end can go wrong.
            let _ = last.parent().map(fs::create_dir_all);
            let _ = fs::write(last, port.to_string());
        }
    }

    /// Lets the window show previews, and cuts its browser off from everything but the previews.
    /// Nothing else in the window needs a network. The policy that each preview comes with is not
    /// enough: see `docs/agreements/engine-interface.md`.
    pub fn close_off(&self, config: &mut Config, is_dev: bool) {
        if let (Some(frames), Some(Csp::DirectiveMap(policy))) =
            (self.frames(), &mut config.app.security.csp)
        {
            let frames = CspDirectiveSources::Inline(frames);
            policy.insert("frame-src".into(), frames);
        }
        let dev_url = config.build.dev_url.as_ref().filter(|_| is_dev);
        let dev_host = dev_url.and_then(|url| Some((url.host_str()?, url.port()?)));
        let args = browser_args(self.port.ok(), dev_host, is_decoding_in_software());
        for window in &mut config.app.windows {
            window.additional_browser_args = Some(args.clone());
        }
    }

    /// Whether there is a server at all.
    pub fn has_port(&self) -> bool {
        self.port.is_ok()
    }

    /// The hosts that previews can have, one after the other, for the window's policy.
    fn frames(&self) -> Option<String> {
        let port = self.port.ok()?;
        let hosts = self.lock();
        let names = hosts.free.iter().chain(hosts.used.keys());
        let frames: Vec<_> = names.map(|name| address_of(name, port)).collect();
        Some(frames.join(" "))
    }

    /// Serves the files of a folder, and nothing else, at an address that nobody can guess.
    /// `entry` is the page in it, with `/` between its parts. The error is for the log.
    ///
    /// The name is that of a host, so each preview is a site of its own and the browser gives it a
    /// process of its own. One that never ends drawing then stops no other. The browser finds the
    /// host without looking anything up, by a rule in `browser-args.json`. That rule is for any name
    /// at our port: the browser of the last run has to get the same arguments (see `new`), and this
    /// server refuses the other names.
    pub fn open(self: &Arc<Self>, folder: &Path, entry: &str) -> Result<Address, &'static str> {
        let port = self.port.map_err(|_| "the preview server has no port")?;
        let folder = fs::canonicalize(folder).map_err(|_| "the preview's folder is not there")?;
        find(&folder, &encoded(entry)).ok_or("the preview's page is not there")?;
        let key = random();
        let mut hosts = self.lock();
        let name = hosts.free.pop_front().ok_or("all hosts are in use")?;
        let url = format!("{}/{key}/{}", address_of(&name, port), encoded(entry));
        hosts.used.insert(name.clone(), Served { key, folder });
        Ok(Address {
            url,
            name,
            server: self.clone(),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Hosts> {
        self.hosts.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Answers requests for as long as the app runs.
    pub async fn serve(self: Arc<Self>, listener: TcpListener) {
        self.keep_port();
        let listener = match tokio::net::TcpListener::from_std(listener) {
            Ok(listener) => listener,
            Err(error) => {
                log::error!("The preview server did not start: {:?}", error.kind());
                return;
            }
        };
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                // Too many files are open, for one. It may pass.
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                continue;
            };
            let server = self.clone();
            tokio::spawn(async move {
                let answer = service_fn(|request| {
                    let server = server.clone();
                    async move { Ok::<_, Infallible>(server.answer(request).await) }
                });
                // The window drops connections whenever it likes.
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), answer)
                    .await;
            });
        }
    }

    async fn answer(self: Arc<Self>, request: Request<Incoming>) -> Response<FileBody> {
        let found = self.find(&request).await;
        let mut response = match found {
            Ok(file) => file.answer(&request),
            Err(status) => refusal(status),
        };
        // A refusal is a page too, so it gets the policy like any other.
        let headers = response.headers_mut();
        for (name, value) in [
            (header::CONTENT_SECURITY_POLICY, POLICY),
            // A frame without an address needs this for its own fonts and modules.
            (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::REFERRER_POLICY, "no-referrer"),
            (header::CACHE_CONTROL, "no-store"),
        ] {
            headers.insert(name, HeaderValue::from_static(value));
        }
        response
    }

    async fn find(&self, request: &Request<Incoming>) -> Result<Found, StatusCode> {
        // A page elsewhere can give its own name this computer's address, and the app itself has
        // names under `localhost`.
        let served = self.served_at(request.headers());
        let Served { key, folder } = served.ok_or(StatusCode::FORBIDDEN)?;
        let path = request.uri().path().strip_prefix('/');
        let path = path.and_then(|path| path.strip_prefix(&key)?.strip_prefix('/'));
        let path = path.ok_or(StatusCode::FORBIDDEN)?.to_owned();
        if ![Method::GET, Method::HEAD].contains(request.method()) {
            return Err(StatusCode::METHOD_NOT_ALLOWED);
        }
        let found = tokio::task::spawn_blocking(move || find(&folder, &path)).await;
        found.ok().flatten().ok_or(StatusCode::NOT_FOUND)
    }

    /// The preview whose whole host this is, name and port. No other host counts.
    fn served_at(&self, headers: &HeaderMap) -> Option<Served> {
        let mut hosts = headers.get_all(header::HOST).iter();
        let host = hosts.next()?.to_str().ok()?;
        if hosts.next().is_some() {
            return None;
        }
        let name = host.strip_suffix(&format!(".localhost:{}", self.port.ok()?))?;
        self.lock().used.get(name).cloned()
    }
}

/// 122 of its bits are random.
fn random() -> String {
    Uuid::new_v4().simple().to_string()
}

fn address_of(name: &str, port: u16) -> String {
    format!("http://{name}.localhost:{port}")
}

/// What the window's browser is started with. wry's own arguments are among them, because it leaves
/// them out as soon as it is given others. `LocalNetworkAccessChecks` stands in wry's list of what
/// is turned off: with that check, the window at `http://tauri.localhost` may show nothing from
/// this computer's own address, and so no preview. `WebRtcHideLocalIpsWithMdns` stands there too:
/// with it, WebRTC asks every computer nearby for a name that ends in `.local`.
fn browser_args(
    port: Option<u16>,
    dev_host: Option<(&str, u16)>,
    is_decoding_in_software: bool,
) -> String {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Args {
        wry: Vec<String>,
        network: Vec<String>,
        software_decoding: Vec<String>,
    }
    let args = include_str!("../browser-args.json");
    let args: Args = serde_json::from_str(args).expect("browser-args.json is in order");
    let mut all = args.wry;
    // Without a server there are no previews. Port 9 is where the missing proxy is, too.
    let port = port.unwrap_or(9).to_string();
    for arg in args.network {
        let mut arg = arg.replace("{previewPort}", &port);
        if let Some((host, port)) = dev_host {
            // `tauri dev` gets the window's own page from a server.
            if arg.starts_with("--proxy-bypass-list=") {
                arg += &format!(";{host}:{port}");
            } else if arg.starts_with("--host-resolver-rules=") {
                arg += &format!(", EXCLUDE {host}");
            }
        }
        all.push(arg);
    }
    if is_decoding_in_software {
        all.extend(args.software_decoding);
    }
    let quoted = |arg: &String| match arg.split_once('=') {
        Some((name, value)) if value.contains(' ') => format!("{name}=\"{value}\""),
        _ => arg.clone(),
    };
    all.iter().map(quoted).collect::<Vec<_>>().join(" ")
}

/// The setting is in one place, with the preview's other one.
fn is_decoding_in_software() -> bool {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Playback {
        software_decoding: bool,
    }
    let playback = include_str!("../../../../packages/preview-clock/src/playback.json");
    let playback: Playback = serde_json::from_str(playback).expect("playback.json is in order");
    playback.software_decoding
}

struct Found {
    file: File,
    length: u64,
    kind: &'static str,
}

impl Found {
    fn answer(mut self, request: &Request<Incoming>) -> Response<FileBody> {
        let range = request.headers().get(header::RANGE);
        let range = range.and_then(|range| wanted(range.to_str().ok()?, self.length));
        let (status, start, end) = match range {
            None => (StatusCode::OK, 0, self.length),
            Some(Some((start, end))) => (StatusCode::PARTIAL_CONTENT, start, end),
            Some(None) => {
                let mut response = refusal(StatusCode::RANGE_NOT_SATISFIABLE);
                let all = format!("bytes */{}", self.length);
                let headers = response.headers_mut();
                headers.insert(header::CONTENT_RANGE, all.parse().expect("digits are fine"));
                return response;
            }
        };
        if self.file.seek(SeekFrom::Start(start)).is_err() {
            return refusal(StatusCode::NOT_FOUND);
        }
        let left = end - start;
        let body = if request.method() == Method::HEAD {
            FileBody::empty()
        } else {
            FileBody::read(self.file, left)
        };
        let mut response = Response::new(body);
        *response.status_mut() = status;
        let headers = response.headers_mut();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(self.kind));
        headers.insert(header::CONTENT_LENGTH, left.into());
        headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
        if status == StatusCode::PARTIAL_CONTENT {
            let part = format!("bytes {start}-{}/{}", end - 1, self.length);
            headers.insert(
                header::CONTENT_RANGE,
                part.parse().expect("digits are fine"),
            );
        }
        response
    }
}

fn refusal(status: StatusCode) -> Response<FileBody> {
    let mut response = Response::new(FileBody::empty());
    *response.status_mut() = status;
    response
}

/// The one part of a file that a `Range` header asks for, as its start and its end, or
/// `Some(None)` if the file has no such part. Anything else gets the whole file, as is allowed.
fn wanted(range: &str, length: u64) -> Option<Option<(u64, u64)>> {
    let (first, last) = range.strip_prefix("bytes=")?.split_once('-')?;
    let is_number = |text: &str| text.bytes().all(|letter| letter.is_ascii_digit());
    if !is_number(first) || !is_number(last) || first.len() + last.len() == 0 {
        return None;
    }
    let (start, end) = if first.is_empty() {
        (length.saturating_sub(last.parse().ok()?), length)
    } else {
        let end = match last {
            "" => length,
            last => last.parse::<u64>().ok()?.saturating_add(1).min(length),
        };
        (first.parse().ok()?, end)
    };
    Some((start < end).then_some((start, end)))
}

/// The file at this address in a folder. Every part of the address has to be the plain name of
/// something in the folder before it. The folder's own path is canonical.
fn find(folder: &Path, address: &str) -> Option<Found> {
    let mut path = folder.to_owned();
    let mut about = None;
    for part in address.split('/') {
        let part = decoded(part)?;
        if !is_plain_name(&part) {
            return None;
        }
        path.push(part);
        let metadata = fs::symlink_metadata(&path).ok()?;
        if leads_elsewhere(&metadata) {
            return None;
        }
        about = Some(metadata);
    }
    if !about?.is_file() || !fs::canonicalize(&path).ok()?.starts_with(folder) {
        return None;
    }
    let file = File::open(&path).ok()?;
    Some(Found {
        length: file.metadata().ok()?.len(),
        kind: kind_of(&path),
        file,
    })
}

/// A link or, on Windows, a junction or a mounted folder.
fn leads_elsewhere(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    metadata.is_symlink()
}

/// Whether this can only name something in the folder it is looked for in, on Windows too.
fn is_plain_name(name: &str) -> bool {
    let is_forbidden = |letter: char| letter.is_control() || r#"/\:*?"<>|"#.contains(letter);
    // This also refuses `.` and `..`. Windows drops dots and spaces at the end.
    if name.is_empty() || name.ends_with(['.', ' ']) || name.contains(is_forbidden) {
        return false;
    }
    // These are devices there, whatever comes after a dot.
    let stem = name.split('.').next().unwrap_or_default();
    let stem = stem.trim_end().to_ascii_uppercase();
    let is_numbered = |port: &str| {
        let number = stem.strip_prefix(port).unwrap_or_default();
        number.chars().count() == 1 && "0123456789¹²³".contains(number)
    };
    let devices = ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"];
    !devices.contains(&stem.as_str()) && !is_numbered("COM") && !is_numbered("LPT")
}

fn decoded(part: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(part.len());
    let mut rest = part.bytes();
    while let Some(byte) = rest.next() {
        if byte != b'%' {
            bytes.push(byte);
            continue;
        }
        let mut digit = || char::from(rest.next()?).to_digit(16);
        bytes.push(u8::try_from(digit()? * 16 + digit()?).ok()?);
    }
    String::from_utf8(bytes).ok()
}

fn encoded(path: &str) -> String {
    let mut text = String::with_capacity(path.len());
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || b"/-_.~".contains(&byte) {
            text.push(char::from(byte));
        } else {
            text.push_str(&format!("%{byte:02X}"));
        }
    }
    text
}

fn kind_of(path: &Path) -> &'static str {
    let end = path.extension().unwrap_or_default().to_string_lossy();
    match end.to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" | "map" => "application/json",
        "txt" => "text/plain; charset=utf-8",
        "wasm" => "application/wasm",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        _ => "application/octet-stream",
    }
}

/// What a thread reads from a file, a few chunks ahead of the window.
struct FileBody {
    chunks: Option<mpsc::Receiver<io::Result<Bytes>>>,
    left: u64,
}

impl FileBody {
    fn empty() -> FileBody {
        FileBody {
            chunks: None,
            left: 0,
        }
    }

    fn read(mut file: File, left: u64) -> FileBody {
        let (sender, chunks) = mpsc::channel(2);
        tokio::task::spawn_blocking(move || {
            let mut left = left;
            while left > 0 {
                let mut chunk = vec![0; usize::try_from(left).unwrap_or(CHUNK).min(CHUNK)];
                let read = match file.read(&mut chunk) {
                    // The file has become shorter.
                    Ok(0) => Err(io::ErrorKind::UnexpectedEof.into()),
                    read => read,
                };
                let is_over = read.is_err();
                let read = read.map(|count| {
                    chunk.truncate(count);
                    left -= count as u64;
                    Bytes::from(chunk)
                });
                // This fails once nobody wants the rest.
                if sender.blocking_send(read).is_err() || is_over {
                    return;
                }
            }
        });
        FileBody {
            chunks: Some(chunks),
            left,
        }
    }
}

impl Body for FileBody {
    type Data = Bytes;
    type Error = io::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, io::Error>>> {
        let Some(chunks) = &mut self.chunks else {
            return Poll::Ready(None);
        };
        let chunk = std::task::ready!(chunks.poll_recv(context));
        if let Some(Ok(chunk)) = &chunk {
            self.left = self.left.saturating_sub(chunk.len() as u64);
        }
        Poll::Ready(chunk.map(|chunk| chunk.map(Frame::data)))
    }

    fn is_end_stream(&self) -> bool {
        self.left == 0
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.left)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use tempfile::TempDir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    use super::*;

    struct Test {
        server: Arc<PreviewServer>,
        address: Address,
        folder: TempDir,
    }

    async fn start() -> Test {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path().join("preview");
        fs::create_dir_all(root.join("my fonts")).unwrap();
        fs::write(root.join("index.html"), "<p>Title</p>").unwrap();
        fs::write(root.join("my fonts").join("ß 100%.woff2"), "font").unwrap();
        fs::write(folder.path().join("secret.txt"), "secret").unwrap();
        let (server, listener) = PreviewServer::new(None);
        tokio::spawn(server.clone().serve(listener.unwrap()));
        let address = server.open(&root, "index.html").unwrap();
        Test {
            server,
            address,
            folder,
        }
    }

    /// The host and the path of an address.
    fn parts(url: &str) -> (&str, &str) {
        let rest = url.strip_prefix("http://").unwrap();
        rest.split_at(rest.find('/').unwrap())
    }

    struct Answer {
        status: u16,
        /// In lower case.
        headers: String,
        body: Vec<u8>,
    }

    impl Test {
        async fn send(&self, request: &str) -> Answer {
            let address = (Ipv4Addr::LOCALHOST, self.server.port.unwrap());
            let mut stream = TcpStream::connect(address).await.unwrap();
            stream.write_all(request.as_bytes()).await.unwrap();
            let mut all = Vec::new();
            stream.read_to_end(&mut all).await.unwrap();
            let end = all.windows(4).position(|four| four == b"\r\n\r\n").unwrap();
            let headers = String::from_utf8(all[..end].to_vec()).unwrap();
            Answer {
                status: headers[9..12].parse().unwrap(),
                headers: headers.to_lowercase(),
                body: all[end + 4..].to_vec(),
            }
        }

        async fn ask(&self, method: &str, path: &str, more: &str) -> Answer {
            let (host, _) = parts(&self.address.url);
            self.send(&format!(
                "{method} {path} HTTP/1.1\r\nHost: {host}\r\n{more}Connection: close\r\n\r\n"
            ))
            .await
        }

        async fn get(&self, path: &str) -> Answer {
            self.ask("GET", &format!("{}{path}", self.place()), "")
                .await
        }

        /// Where the preview's folder is at its host, with a slash at both ends.
        fn place(&self) -> &str {
            let (_, path) = parts(&self.address.url);
            path.strip_suffix("index.html").unwrap()
        }

        async fn get_url(&self, url: &str) -> Answer {
            let (host, path) = parts(url);
            self.get_from(&format!("Host: {host}\r\n"), path).await
        }

        async fn get_from(&self, hosts: &str, path: &str) -> Answer {
            let request = format!("GET {path} HTTP/1.1\r\n{hosts}Connection: close\r\n\r\n");
            self.send(&request).await
        }
    }

    /// The other side of the agreement: `engine-interface.md`.
    #[test]
    fn the_policy_is_the_one_agreed_on() {
        let agreement = include_str!("../../../../docs/agreements/engine-interface.md");
        assert!(agreement.contains(&format!("```\n{POLICY}\n```")));
    }

    #[test]
    fn the_same_port_is_used_again_unless_it_is_taken() {
        let folder = tempfile::tempdir().unwrap();
        let last = folder.path().join("app").join("preview-port");
        let port_of = |server: &PreviewServer| server.port.unwrap();
        let (first, listener) = PreviewServer::new(Some(&last));
        first.keep_port();
        // A second app gets another port, and leaves the file alone.
        let (second, other) = PreviewServer::new(Some(&last));
        assert_ne!(port_of(&first), port_of(&second));
        drop((listener, other));
        let (third, listener) = PreviewServer::new(Some(&last));
        assert_eq!(port_of(&third), port_of(&first));
        drop(listener);
        fs::write(&last, "nothing").unwrap();
        assert!(PreviewServer::new(Some(&last)).0.port.is_ok());
    }

    #[test]
    fn an_app_without_a_port_starts_and_says_why() {
        let server = PreviewServer::without_port();
        assert_eq!(server.frames(), None);
        let reason = "The preview server got no port: PermissionDenied";
        assert_eq!(server.refusal().as_deref(), Some(reason));
        assert_eq!(PreviewServer::new(None).0.refusal(), None);

        // The window is closed off as ever, and may show no frames.
        let config: Config = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let mut closed_off = config.clone();
        server.close_off(&mut closed_off, false);
        assert_eq!(closed_off.app.security.csp, config.app.security.csp);
        let args = closed_off.app.windows[0].additional_browser_args.clone();
        let args = args.unwrap();
        for arg in ["--proxy-server=", "--host-resolver-rules="] {
            assert!(args.contains(arg), "{arg} in {args}");
        }
        let folder = tempfile::tempdir().unwrap();
        fs::write(folder.path().join("index.html"), "").unwrap();
        assert!(server.open(folder.path(), "index.html").is_err());
    }

    #[test]
    fn the_window_may_show_previews_and_nothing_else_from_a_network() {
        let config: Config = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let (server, _listener) = PreviewServer::new(None);
        let port = server.port.unwrap();
        let mut closed_off = config.clone();
        server.close_off(&mut closed_off, false);
        let security = serde_json::to_value(&closed_off.app.security).unwrap();
        let frames = security["csp"]["frame-src"].as_str().unwrap();
        let frames: HashSet<_> = frames.split(' ').collect();
        assert_eq!(frames.len(), NAMES);
        for frame in &frames {
            // No name stands for others, and none can begin with one of the app's own.
            let name = frame.strip_prefix("http://").unwrap();
            let name = name.strip_suffix(&format!(".localhost:{port}")).unwrap();
            assert_eq!(name.len(), 32);
            assert!(name.bytes().all(|letter| letter.is_ascii_hexdigit()));
        }
        let folder = tempfile::tempdir().unwrap();
        fs::write(folder.path().join("index.html"), "").unwrap();
        for _ in 0..3 {
            let address = server.open(folder.path(), "index.html").unwrap();
            let (host, _) = parts(&address.url);
            assert!(frames.contains(format!("http://{host}").as_str()));
        }
        assert_eq!(security["csp"]["default-src"], "'self'");

        let args = closed_off.app.windows[0]
            .additional_browser_args
            .clone()
            .unwrap();
        for arg in [
            "--proxy-server=http://127.0.0.1:9".to_owned(),
            format!("--proxy-bypass-list=<-loopback>;*.localhost:{port}"),
            // A browser knows only one of these two, and says nothing of the other.
            "--webrtc-ip-handling-policy=disable_non_proxied_udp".into(),
            "--force-webrtc-ip-handling-policy=disable_non_proxied_udp".into(),
            format!(
                "--host-resolver-rules=\"MAP *.localhost:{port} 127.0.0.1:{port}, \
                 MAP * ~NOTFOUND, EXCLUDE 127.0.0.1\""
            ),
        ] {
            assert!(
                format!("{args} ").contains(&format!("{arg} ")),
                "{arg} in {args}"
            );
        }

        let mut in_dev = config;
        server.close_off(&mut in_dev, true);
        let args = in_dev.app.windows[0]
            .additional_browser_args
            .clone()
            .unwrap();
        assert!(
            args.contains(&format!(";*.localhost:{port};localhost:1420 ")),
            "{args}"
        );
        assert!(
            args.contains(r#"EXCLUDE 127.0.0.1, EXCLUDE localhost""#),
            "{args}"
        );
    }

    #[test]
    fn video_is_decoded_in_software_only_if_that_is_set() {
        let switch = "--disable-accelerated-video-decode";
        assert!(browser_args(Some(1), None, true).ends_with(switch));
        assert!(!browser_args(Some(1), None, false).contains(switch));
    }

    /// wry leaves its own arguments out when it is given any, so they are in ours. When this
    /// fails, compare `additional_browser_args` in wry's `src/webview2/mod.rs` with
    /// `browser-args.json`, and then write the new version here.
    #[test]
    fn the_arguments_of_wry_itself_are_kept() {
        let lock = include_str!("../../../../Cargo.lock");
        assert!(lock.contains("name = \"wry\"\nversion = \"0.58.2\"\n"));
        let args = browser_args(None, None, false);
        // The last two features are ours. Of two switches with one name only the last counts, so
        // they have to stand in wry's own list.
        assert!(args.starts_with(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,\
             LocalNetworkAccessChecks,WebRtcHideLocalIpsWithMdns --autoplay-policy=no-user-gesture-required "
        ));
        let mut names: Vec<_> = args.split(" --").map(|arg| arg.split('=').next()).collect();
        let count = names.len();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), count);
    }

    #[tokio::test]
    async fn a_preview_is_served_with_its_policy() {
        let test = start().await;
        let answer = test.get("index.html").await;
        assert_eq!(
            (answer.status, answer.body),
            (200, b"<p>Title</p>".to_vec())
        );
        for header in [
            &format!("content-security-policy: {}", POLICY.to_lowercase()),
            "access-control-allow-origin: *",
            "content-type: text/html; charset=utf-8",
            "x-content-type-options: nosniff",
            "referrer-policy: no-referrer",
            "cache-control: no-store",
            "content-length: 12",
        ] {
            assert!(
                answer.headers.contains(header),
                "{header}: {}",
                answer.headers
            );
        }
        let font = test.get("my%20fonts/%C3%9F%20100%25.woff2").await;
        assert_eq!((font.status, font.body), (200, b"font".to_vec()));

        let (_, path) = parts(&test.address.url);
        let head = test.ask("HEAD", path, "").await;
        assert_eq!((head.status, head.body.len()), (200, 0));
        assert!(head.headers.contains("content-length: 12"));
    }

    #[tokio::test]
    async fn a_page_with_an_odd_name_gets_an_address_that_works() {
        let test = start().await;
        let root = test.folder.path().join("preview");
        let name = "a#ü.html";
        fs::write(root.join("my fonts").join(name), "odd").unwrap();
        let address = test
            .server
            .open(&root, &format!("my fonts/{name}"))
            .unwrap();
        assert_eq!(test.get_url(&address.url).await.body, b"odd");
    }

    #[tokio::test]
    async fn each_preview_is_a_site_of_its_own() {
        let test = start().await;
        let root = test.folder.path().join("preview");
        let other = test.server.open(&root, "index.html").unwrap();
        let port = test.server.port.unwrap();
        for address in [&test.address, &other] {
            let (host, path) = parts(&address.url);
            let name = host.strip_suffix(&format!(".localhost:{port}")).unwrap();
            let key = path.strip_prefix('/').unwrap();
            let key = key.strip_suffix("/index.html").unwrap();
            for random in [name, key] {
                assert_eq!(Uuid::try_parse(random).unwrap().get_version_num(), 4);
            }
        }
        let (one, two) = (parts(&other.url), parts(&test.address.url));
        assert_ne!(one.0, two.0);
        assert_ne!(one.1, two.1);
    }

    /// The process of a preview that is gone can go on for a while, and a new one at the same host
    /// would get into it.
    #[tokio::test]
    async fn a_name_comes_back_only_when_all_others_were_used_after_it() {
        let test = start().await;
        let root = test.folder.path().join("preview");
        let open = || test.server.open(&root, "index.html");
        let host_of = |address: &Address| parts(&address.url).0.to_owned();
        let own = host_of(&test.address);
        let mut dropped = Vec::new();
        let mut last = String::new();
        // One of the names is in use all the time.
        for _ in 1..NAMES {
            let address = open().unwrap();
            dropped.push(host_of(&address));
            if last.is_empty() {
                last = address.url.clone();
            }
        }
        let all: HashSet<_> = dropped.iter().collect();
        assert_eq!(all.len(), NAMES - 1);
        assert!(!all.contains(&own));

        let again: Vec<_> = (0..3).map(|_| open().unwrap()).collect();
        let hosts: Vec<_> = again.iter().map(host_of).collect();
        assert_eq!(hosts, dropped[..3]);
        // The old address is not valid again, although its host is.
        assert_ne!(again[0].url, last);
        let old = test.get_url(&last).await;
        assert_eq!((old.status, old.body.len()), (403, 0));
        assert_eq!(test.get_url(&again[0].url).await.status, 200);
        assert_eq!(test.get("index.html").await.status, 200);
    }

    #[tokio::test]
    async fn there_are_no_more_previews_at_once_than_names() {
        let test = start().await;
        let root = test.folder.path().join("preview");
        let open = || test.server.open(&root, "index.html");
        let mut all: Vec<_> = (1..NAMES).map(|_| open().unwrap()).collect();
        assert!(open().is_err());
        assert_eq!(test.get("index.html").await.status, 200);
        all.pop();
        assert!(open().is_ok());
    }

    #[tokio::test]
    async fn nothing_is_given_without_the_right_address() {
        let test = start().await;
        let port = test.server.port.unwrap();
        let (own, path) = parts(&test.address.url);
        let name = own.split('.').next().unwrap();
        let guess = Uuid::new_v4().simple().to_string();
        let hosts = [
            // The other addresses of this computer.
            format!("127.0.0.1:{port}"),
            format!("localhost:{port}"),
            format!("[::1]:{port}"),
            "example.com".into(),
            // The app's own names, with and without the port.
            format!("tauri.localhost:{port}"),
            format!("ipc.localhost:{port}"),
            format!("mwmedia.localhost:{port}"),
            "tauri.localhost".into(),
            // Nearly the right name.
            format!("{guess}.localhost:{port}"),
            format!("{name}.localhost"),
            format!("{name}.localhost:{}", port ^ 1),
            format!("{name}.localhost:{port}0"),
            format!("{name}.localhost:{port}.example.com"),
            format!("{name}.localhost.:{port}"),
            format!("a.{name}.localhost:{port}"),
            format!("{name}:{port}"),
            format!("{name}.example.com:{port}"),
            format!("{}.localhost:{port}", &name[1..]),
            format!(".localhost:{port}"),
            format!("{}.localhost:{port}", name.to_uppercase()),
            format!("{name}.LOCALHOST:{port}"),
        ];
        assert_ne!(name, name.to_uppercase());
        let mut lines: Vec<_> = hosts
            .iter()
            .map(|host| format!("Host: {host}\r\n"))
            .collect();
        lines.push(String::new());
        lines.push(format!("Host: {own}\r\nHost: {own}\r\n"));
        lines.push(format!("Host: {own}\r\nHost: example.com\r\n"));
        for hosts in lines {
            // The name used to stand in the path.
            for path in [path, &format!("/{name}{path}")] {
                let answer = test.get_from(&hosts, path).await;
                assert_eq!((answer.status, answer.body.len()), (403, 0), "{hosts}");
                let policy = "content-security-policy: default-src 'self'";
                assert!(answer.headers.contains(policy));
            }
        }
        for hosts in ["", "Host: example.com\r\n"] {
            let request = format!("GET {path} HTTP/1.0\r\n{hosts}\r\n");
            let answer = test.send(&request).await;
            assert_eq!((answer.status, answer.body.len()), (403, 0));
        }
        // An address in the request's first line has no say, even if it is right.
        let full = format!("http://{own}{path}");
        let answer = test.get_from("Host: example.com\r\n", &full).await;
        assert_eq!((answer.status, answer.body.len()), (403, 0));
        // The right host without the right path.
        let key = test.place().trim_matches('/');
        for path in [
            "/",
            "//",
            "*",
            "/index.html",
            "//index.html",
            &format!("/{key}"),
            &format!("//{key}/index.html"),
            &format!("/{}/index.html", key.to_uppercase()),
            &format!("/{guess}/index.html"),
            &format!("/{name}{path}"),
        ] {
            let answer = test.ask("GET", path, "").await;
            assert_eq!((answer.status, answer.body.len()), (403, 0), "{path}");
        }
        for method in ["POST", "PUT", "DELETE", "OPTIONS"] {
            assert_eq!(test.ask(method, path, "").await.status, 405);
        }
    }

    #[tokio::test]
    async fn a_preview_gives_nothing_of_another() {
        let test = start().await;
        let root = test.folder.path().join("another");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("own.html"), "own").unwrap();
        let other = test.server.open(&root, "own.html").unwrap();
        assert_eq!(test.get_url(&other.url).await.body, b"own");
        let answer = test.get("own.html").await;
        assert_eq!((answer.status, answer.body.len()), (404, 0));
        // Neither half of its address is of use with the half of another.
        let (host, path) = parts(&other.url);
        let (own_host, own_path) = parts(&test.address.url);
        for (host, path) in [(own_host, path), (host, own_path)] {
            let answer = test.get_from(&format!("Host: {host}\r\n"), path).await;
            assert_eq!((answer.status, answer.body.len()), (403, 0));
        }
    }

    #[tokio::test]
    async fn a_preview_ends_with_its_address_and_not_before() {
        let test = start().await;
        let root = test.folder.path().join("preview");
        let other = test.server.open(&root, "index.html").unwrap();
        let url = other.url.clone();
        assert_eq!(test.get_url(&url).await.status, 200);
        drop(other);
        assert_eq!(test.get_url(&url).await.status, 403);
        assert_eq!(test.get("index.html").await.status, 200);
    }

    #[tokio::test]
    async fn nothing_outside_the_folder_is_given() {
        let test = start().await;
        let secret = test.folder.path().join("secret.txt");
        let absolute = secret.to_str().unwrap().replace('\\', "/");
        for path in [
            "../secret.txt",
            "%2e%2e/secret.txt",
            "%2E%2E%2Fsecret.txt",
            "..%5csecret.txt",
            "..\\secret.txt",
            "my%20fonts/../../secret.txt",
            "./index.html",
            "my%20fonts/%2e/../index.html",
            &absolute,
            &format!("/{absolute}"),
            &absolute.replace('/', "%2F"),
            "C:/Windows/win.ini",
            "C%3A%5CWindows%5Cwin.ini",
            "%5C%5C.%5CC%3A%5Cindex.html",
            "index.html::$DATA",
            "index.html%3A%3A%24DATA",
            "index.html.",
            "index.html%20",
            "index.html%00",
            "index.html%00.png",
            "index.html/",
            "/index.html",
            "NUL",
            "con.html",
            "COM1",
            "%252e%252e/secret.txt",
            "%zz",
            "%2",
            "%ff",
            "%+2e%+2e/secret.txt",
            "",
            "my%20fonts",
            "my%20fonts/",
            "missing.html",
        ] {
            let answer = test.get(path).await;
            assert!(
                [400, 404].contains(&answer.status),
                "{path}: {}",
                answer.status
            );
            assert!(answer.body.is_empty(), "{path}");
        }
    }

    #[test]
    fn names_that_windows_reads_differently_are_no_names() {
        for name in [
            "a.html",
            "a b.css",
            "COM.js",
            "COM10",
            "console.js",
            ".x",
            "ß",
        ] {
            assert!(is_plain_name(name), "{name}");
        }
        for name in [
            "aux", "Aux.js", "lpt9.txt", "com¹", "nul .txt", "a*", "a?", "CONIN$",
        ] {
            assert!(!is_plain_name(name), "{name}");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn links_are_not_followed() {
        use std::os::unix::fs::symlink;
        let test = start().await;
        let root = test.folder.path().join("preview");
        symlink(test.folder.path().join("secret.txt"), root.join("a.txt")).unwrap();
        symlink(test.folder.path(), root.join("up")).unwrap();
        symlink(root.join("index.html"), root.join("inside.html")).unwrap();
        for path in ["a.txt", "up/secret.txt", "inside.html"] {
            assert_eq!(test.get(path).await.status, 404, "{path}");
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn junctions_are_not_followed() {
        let test = start().await;
        let junction = test.folder.path().join("preview").join("up");
        let made = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .args([&junction, &test.folder.path().to_owned()])
            .output()
            .unwrap();
        assert!(made.status.success());
        assert_eq!(fs::read(junction.join("secret.txt")).unwrap(), b"secret");
        assert_eq!(test.get("up/secret.txt").await.status, 404);
    }

    #[tokio::test]
    async fn a_part_of_a_file_can_be_asked_for() {
        let test = start().await;
        let bytes: Vec<u8> = (0..1_000_000_u32).map(|n| (n % 251) as u8).collect();
        fs::write(test.folder.path().join("preview").join("a.mp4"), &bytes).unwrap();
        let path = &format!("{}a.mp4", test.place());
        assert_eq!(test.get("a.mp4").await.body, bytes);
        for (range, start, end) in [
            ("0-99", 0, 100),
            ("999990-", 999_990, 1_000_000),
            ("-5", 999_995, 1_000_000),
            ("300000-9999999999", 300_000, 1_000_000),
        ] {
            let answer = test
                .ask("GET", path, &format!("Range: bytes={range}\r\n"))
                .await;
            assert_eq!(answer.status, 206);
            assert!(answer.body == bytes[start..end], "{range}");
            let part = format!("content-range: bytes {start}-{}/1000000", end - 1);
            assert!(answer.headers.contains(&part), "{}", answer.headers);
        }
        for range in ["1000000-", "5-4", "-0"] {
            let answer = test
                .ask("GET", path, &format!("Range: bytes={range}\r\n"))
                .await;
            assert_eq!((answer.status, answer.body.len()), (416, 0), "{range}");
        }
        for range in ["bytes=0-1,5-6", "bytes=a-b", "bytes=-", "lines=1-2"] {
            let answer = test.ask("GET", path, &format!("Range: {range}\r\n")).await;
            assert_eq!(
                (answer.status, answer.body.len()),
                (200, bytes.len()),
                "{range}"
            );
        }
    }

    #[test]
    fn a_folder_without_the_page_is_not_served() {
        let (server, _listener) = PreviewServer::new(None);
        let folder = tempfile::tempdir().unwrap();
        assert!(server.open(folder.path(), "index.html").is_err());
        assert!(
            server
                .open(&folder.path().join("gone"), "index.html")
                .is_err()
        );
        assert!(server.lock().used.is_empty());
    }
}

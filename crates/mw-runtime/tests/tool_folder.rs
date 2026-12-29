use std::collections::VecDeque;
use std::io::{Cursor, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mw_runtime::{
    ChromePin, Download, DownloadError, Downloader, Fetching, FfmpegPin, ToolFolder, ToolPins,
};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::time::timeout;
use zip::ZipWriter;
use zip::write::SimpleFileOptions;

/// Far longer than anything here should take, even on a slow machine.
const PATIENCE: Duration = Duration::from_secs(30);

fn zip_of(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    // Not made smaller, so that a test can break off inside a file.
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for (name, content) in files {
        zip.start_file(*name, options).unwrap();
        zip.write_all(content).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

/// Large enough that it does not leave in one piece.
fn chrome_zip() -> Vec<u8> {
    let program: Vec<u8> = (0..600_000_u32).map(|n| (n % 251) as u8).collect();
    zip_of(&[
        ("chrome-win64/chrome.exe", &program),
        ("chrome-win64/locales/Zoë.pak", b"words"),
    ])
}

fn ffmpeg_zip() -> Vec<u8> {
    zip_of(&[
        ("ffmpeg-9/bin/ffmpeg.exe", b"the ffmpeg program"),
        ("ffmpeg-9/bin/ffprobe.exe", b"the ffprobe program"),
    ])
}

/// How the server answers one request.
#[derive(Clone)]
enum Reply {
    /// The file, or the part of it that was asked for.
    File(Vec<u8>),
    /// The whole file, whatever part was asked for.
    WholeFile(Vec<u8>),
    /// As `File`, but the connection ends after so many bytes.
    BreaksAfter(usize, Vec<u8>),
    /// As `File`, but nothing more comes after so many bytes.
    StallsAfter(usize, Vec<u8>),
    /// A status with a web page.
    Page(u16),
    /// A web page that does not say that it is one, nor how long it is.
    SilentPage,
}

/// The first line and the range of every request.
type Asked = Arc<Mutex<Vec<(String, Option<usize>)>>>;

/// A server that answers each request with the next reply, and the last one again and again.
struct Server {
    address: String,
    asked: Asked,
    /// Hears when a reply that stalls has got that far.
    stalled: mpsc::UnboundedReceiver<()>,
}

impl Server {
    async fn start(replies: impl IntoIterator<Item = Reply>) -> Server {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}/file.zip", listener.local_addr().unwrap());
        let asked = Arc::new(Mutex::new(Vec::new()));
        let mut replies = VecDeque::from_iter(replies);
        let (stall, stalled) = mpsc::unbounded_channel();
        let heard = asked.clone();
        tokio::spawn(async move {
            while let Ok((connection, _)) = listener.accept().await {
                let reply = if replies.len() > 1 {
                    replies.pop_front().unwrap()
                } else {
                    replies[0].clone()
                };
                tokio::spawn(answer(connection, reply, heard.clone(), stall.clone()));
            }
        });
        Server {
            address,
            asked,
            stalled,
        }
    }

    /// Where each request asked to begin.
    fn starts(&self) -> Vec<Option<usize>> {
        let asked = self.asked.lock().unwrap();
        asked.iter().map(|(_, start)| *start).collect()
    }
}

async fn answer(
    mut connection: TcpStream,
    reply: Reply,
    asked: Asked,
    stall: mpsc::UnboundedSender<()>,
) {
    let mut request = Vec::new();
    while !request.ends_with(b"\r\n\r\n") {
        request.push(connection.read_u8().await.unwrap());
    }
    let request = String::from_utf8(request).unwrap();
    let start = request.lines().find_map(|line| {
        let (name, value) = line.split_once(": ")?;
        let range = value.strip_prefix("bytes=")?.strip_suffix('-')?;
        name.eq_ignore_ascii_case("range")
            .then(|| range.parse().unwrap())
    });
    let first = request.lines().next().unwrap().to_string();
    asked.lock().unwrap().push((first, start));

    let from = start.unwrap_or(0);
    let (head, body, sent) = match &reply {
        Reply::File(file) | Reply::BreaksAfter(_, file) | Reply::StallsAfter(_, file) => {
            let body = file[from..].to_vec();
            let status = match start {
                Some(from) => format!(
                    "206 Partial Content\r\nContent-Range: bytes {from}-{}/{}",
                    file.len() - 1,
                    file.len()
                ),
                None => "200 OK".into(),
            };
            let sent = match reply {
                Reply::BreaksAfter(sent, _) | Reply::StallsAfter(sent, _) => sent,
                _ => body.len(),
            };
            let length = body.len();
            (format!("{status}\r\nContent-Length: {length}"), body, sent)
        }
        Reply::WholeFile(file) => {
            let head = format!("200 OK\r\nContent-Length: {}", file.len());
            (head, file.clone(), file.len())
        }
        Reply::Page(status) => {
            let page = b"<html>Welcome to the hotel</html>".to_vec();
            let head = format!(
                "{status} Whatever\r\nContent-Type: text/html\r\nContent-Length: {}",
                page.len()
            );
            let sent = page.len();
            (head, page, sent)
        }
        Reply::SilentPage => {
            let page = b"<html>Welcome to the hotel</html>".to_vec();
            let sent = page.len();
            ("200 OK".into(), page, sent)
        }
    };
    let head = format!("HTTP/1.1 {head}\r\nConnection: close\r\n\r\n");
    // The other side may leave at any moment.
    let _ = connection.write_all(head.as_bytes()).await;
    let _ = connection.write_all(&body[..sent]).await;
    let _ = connection.flush().await;
    if matches!(reply, Reply::StallsAfter(..)) {
        let _ = stall.send(());
        // Until the other side gives up.
        let _ = connection.read_u8().await;
    }
}

fn download(name: &str, address: &str, file: &[u8]) -> Download {
    Download {
        name: name.into(),
        version: "1.2.3".into(),
        url: address.into(),
        bytes: file.len() as u64,
        sha256: format!("{:x}", HexOf(&Sha256::digest(file))),
        leave_out: Vec::new(),
    }
}

struct HexOf<'a>(&'a [u8]);

impl std::fmt::LowerHex for HexOf<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.iter().try_for_each(|byte| write!(f, "{byte:02x}"))
    }
}

/// Chrome and FFmpeg from two servers, into a folder with a space and an accent.
struct Setting {
    _temp: tempfile::TempDir,
    folder: ToolFolder,
    chrome: Server,
    ffmpeg: Server,
}

impl Setting {
    async fn new(chrome: impl IntoIterator<Item = Reply>) -> Setting {
        Setting::expecting(&chrome_zip(), chrome).await
    }

    async fn expecting(file: &[u8], replies: impl IntoIterator<Item = Reply>) -> Setting {
        let temp = tempfile::tempdir().unwrap();
        let chrome = Server::start(replies).await;
        let ffmpeg = Server::start([Reply::File(ffmpeg_zip())]).await;
        let pins = ToolPins {
            chrome: ChromePin {
                download: download("Chrome", &chrome.address, file),
                program: "chrome-win64/chrome.exe".into(),
            },
            ffmpeg: FfmpegPin {
                download: download("FFmpeg", &ffmpeg.address, &ffmpeg_zip()),
                ffmpeg: "ffmpeg-9/bin/ffmpeg.exe".into(),
                ffprobe: "ffmpeg-9/bin/ffprobe.exe".into(),
            },
        };
        let mut folder = ToolFolder::new(temp.path().join("Zoë Smith").join("tools"), pins);
        folder.downloader = Downloader {
            pause: Duration::from_millis(1),
            ..Downloader::default()
        };
        Setting {
            _temp: temp,
            folder,
            chrome,
            ffmpeg,
        }
    }

    async fn fetch(&self) -> Result<mw_runtime::Tools, DownloadError> {
        timeout(PATIENCE, self.folder.fetch(|_| {}))
            .await
            .expect("it should not hang")
    }

    /// Everything is there and nothing else is.
    fn is_complete(&self) -> bool {
        let Some(tools) = self.folder.tools() else {
            return false;
        };
        let program = std::fs::read(&tools.chrome).unwrap();
        assert_eq!(program.len(), 600_000);
        assert_eq!(program[250..252], [250, 0]);
        assert_eq!(std::fs::read(tools.ffmpeg).unwrap(), b"the ffmpeg program");
        assert_eq!(
            std::fs::read(tools.ffprobe).unwrap(),
            b"the ffprobe program"
        );
        let words = tools.chrome.with_file_name("locales").join("Zoë.pak");
        assert_eq!(std::fs::read(words).unwrap(), b"words");
        assert_eq!(self.names(), ["chrome-1.2.3", "ffmpeg-1.2.3"]);
        true
    }

    fn names(&self) -> Vec<String> {
        names_in(self.folder.path())
    }
}

fn names_in(folder: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(folder) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

#[tokio::test]
async fn fetches_and_unpacks_what_is_missing() {
    let setting = Setting::new([Reply::File(chrome_zip())]).await;
    let total = (chrome_zip().len() + ffmpeg_zip().len()) as u64;
    assert_eq!(setting.folder.tools(), None);
    assert_eq!(setting.folder.bytes_needed(), total);

    let mut steps = Vec::new();
    let fetched = setting.folder.fetch(|step| steps.push(step));
    let tools = timeout(PATIENCE, fetched).await.unwrap().unwrap();
    assert_eq!(setting.folder.tools(), Some(tools));
    assert_eq!(setting.folder.bytes_needed(), 0);
    assert!(setting.is_complete());

    // The bytes of both downloads are counted together, and never go back.
    assert_eq!(steps.pop(), Some(Fetching::Checking));
    let mut last = 0;
    for step in &steps {
        let Fetching::Downloading {
            what,
            done,
            total: all,
        } = step
        else {
            panic!("{step:?} came too early");
        };
        assert_eq!(*all, total);
        assert!(*done >= last, "{done} came after {last}");
        last = *done;
        let chrome = chrome_zip().len() as u64;
        assert_eq!(what, if *done > chrome { "FFmpeg" } else { what });
    }
    assert_eq!(last, total);
}

#[tokio::test]
async fn a_tool_that_is_ready_is_not_fetched_again() {
    let setting = Setting::new([Reply::File(chrome_zip())]).await;
    setting.fetch().await.unwrap();
    setting.fetch().await.unwrap();
    assert_eq!(setting.chrome.starts().len(), 1);
    assert_eq!(setting.ffmpeg.starts().len(), 1);

    // Antivirus software can take a program away. Only that one is fetched again.
    std::fs::remove_file(setting.folder.tools().unwrap().ffprobe).unwrap();
    assert_eq!(setting.folder.tools(), None);
    setting.fetch().await.unwrap();
    assert!(setting.is_complete());
    assert_eq!(setting.chrome.starts().len(), 1);
    assert_eq!(setting.ffmpeg.starts().len(), 2);
}

#[tokio::test]
async fn a_broken_connection_carries_on_where_it_stopped() {
    let file = chrome_zip();
    let setting = Setting::new([
        Reply::BreaksAfter(200_000, file.clone()),
        Reply::BreaksAfter(100_000, file.clone()),
        Reply::File(file),
    ])
    .await;
    setting.fetch().await.unwrap();
    assert!(setting.is_complete());
    assert_eq!(
        setting.chrome.starts(),
        [None, Some(200_000), Some(300_000)]
    );
}

#[tokio::test]
async fn a_connection_that_stalls_is_given_up_and_carried_on() {
    let file = chrome_zip();
    let mut setting =
        Setting::new([Reply::StallsAfter(200_000, file.clone()), Reply::File(file)]).await;
    setting.folder.downloader.stall = Duration::from_millis(500);
    setting.fetch().await.unwrap();
    assert!(setting.is_complete());
    assert_eq!(setting.chrome.starts(), [None, Some(200_000)]);
}

#[tokio::test]
async fn a_server_without_ranges_starts_again() {
    let file = chrome_zip();
    let setting = Setting::new([
        Reply::BreaksAfter(200_000, file.clone()),
        Reply::WholeFile(file),
    ])
    .await;
    setting.fetch().await.unwrap();
    assert!(setting.is_complete());
    assert_eq!(setting.chrome.starts(), [None, Some(200_000)]);
}

#[tokio::test]
async fn a_connection_that_stays_broken_is_a_failure_that_the_next_try_carries_on_from() {
    let file = chrome_zip();
    let mut setting = Setting::new([
        Reply::BreaksAfter(200_000, file.clone()),
        Reply::BreaksAfter(0, file.clone()),
        Reply::File(file),
    ])
    .await;
    setting.folder.downloader.tries = 2;
    let error = setting.fetch().await.unwrap_err();
    assert!(
        matches!(error, DownloadError::NoConnection { .. }),
        "{error:?}"
    );
    assert_eq!(
        error.to_string(),
        "Chrome could not be downloaded. Check your internet connection and try again."
    );
    assert_eq!(setting.folder.tools(), None);
    let total = (chrome_zip().len() + ffmpeg_zip().len()) as u64;
    assert_eq!(setting.folder.bytes_needed(), total - 200_000);

    setting.fetch().await.unwrap();
    assert!(setting.is_complete());
    assert_eq!(setting.chrome.starts().last(), Some(&Some(200_000)));
}

#[tokio::test]
async fn no_connection_at_all_is_a_failure() {
    let mut setting = Setting::new([Reply::File(chrome_zip())]).await;
    // Nothing listens on port 9.
    setting.folder.pins.chrome.download.url = "http://127.0.0.1:9/file.zip".into();
    let error = setting.fetch().await.unwrap_err();
    assert!(
        matches!(error, DownloadError::NoConnection { .. }),
        "{error:?}"
    );
}

#[tokio::test]
async fn a_wrong_checksum_is_deleted_and_named() {
    let mut damaged = chrome_zip();
    damaged[300_000] ^= 1;
    let setting = Setting::new([Reply::File(damaged), Reply::File(chrome_zip())]).await;
    let error = setting.fetch().await.unwrap_err();
    assert!(
        matches!(error, DownloadError::WrongChecksum { .. }),
        "{error:?}"
    );
    assert_eq!(
        error.to_string(),
        "The download of Chrome was damaged, so it was deleted. Please try again."
    );
    assert_eq!(setting.folder.tools(), None);
    // The good one is kept for the next try.
    assert_eq!(setting.names(), ["ffmpeg-1.2.3.zip.part"]);

    setting.fetch().await.unwrap();
    assert!(setting.is_complete());
    assert_eq!(setting.chrome.starts(), [None, None]);
    assert_eq!(setting.ffmpeg.starts(), [None]);
}

#[tokio::test]
async fn a_web_page_in_place_of_the_file_is_a_failure_and_spoils_nothing() {
    let file = chrome_zip();
    for page in [Reply::Page(200), Reply::Page(511), Reply::SilentPage] {
        let mut setting = Setting::new([
            Reply::BreaksAfter(200_000, file.clone()),
            page.clone(),
            page.clone(),
            Reply::File(file.clone()),
        ])
        .await;
        setting.folder.downloader.tries = 2;
        // First with a part of the file there, and then with none.
        for start_over in [false, true] {
            if start_over {
                std::fs::remove_file(setting.folder.path().join("chrome-1.2.3.zip.part")).unwrap();
            }
            let error = setting.fetch().await.unwrap_err();
            assert!(
                matches!(error, DownloadError::NotTheFile { .. }),
                "{error:?}"
            );
            assert_eq!(
                error.to_string(),
                "Something else arrived in place of Chrome. Some networks, such as those in \
                 hotels, do this until you sign in. Open a web page in your browser, sign in if \
                 it asks you to, and try again."
            );
            let kept: &[&str] = if start_over {
                &[]
            } else {
                &["chrome-1.2.3.zip.part"]
            };
            assert_eq!(setting.names(), kept);
        }
        setting.fetch().await.unwrap();
        assert!(setting.is_complete());
    }
}

#[tokio::test]
async fn a_server_that_refuses_is_a_failure() {
    let setting = Setting::new([Reply::Page(404)]).await;
    let error = setting.fetch().await.unwrap_err();
    assert!(
        matches!(error, DownloadError::Refused { status: 404, .. }),
        "{error:?}"
    );
    // It would only refuse again.
    assert_eq!(setting.chrome.starts().len(), 1);

    // A server that has trouble may be better in a moment.
    let setting = Setting::new([Reply::Page(503), Reply::File(chrome_zip())]).await;
    setting.fetch().await.unwrap();
    assert!(setting.is_complete());
}

#[tokio::test]
async fn closing_half_way_carries_on_the_next_time() {
    let file = chrome_zip();
    let mut setting =
        Setting::new([Reply::StallsAfter(200_000, file.clone()), Reply::File(file)]).await;
    let got_that_far = async {
        setting.chrome.stalled.recv().await.unwrap();
        // The rest of what was sent is still being written.
        while setting.folder.bytes_needed()
            > (chrome_zip().len() + ffmpeg_zip().len()) as u64 - 200_000
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    // The app is closed: the work is dropped where it is.
    tokio::select! {
        _ = setting.folder.fetch(|_| {}) => panic!("it should not end"),
        () = got_that_far => {}
        () = tokio::time::sleep(PATIENCE) => panic!("it should have begun"),
    }
    setting.fetch().await.unwrap();
    assert!(setting.is_complete());
    assert_eq!(setting.chrome.starts(), [None, Some(200_000)]);
}

#[tokio::test]
async fn closing_while_unpacking_starts_that_again() {
    let setting = Setting::new([Reply::File(chrome_zip())]).await;
    let half = setting.folder.path().join("chrome-1.2.3.unpacking");
    std::fs::create_dir_all(half.join("chrome-win64")).unwrap();
    std::fs::write(half.join("chrome-win64/chrome.exe"), "half a prog").unwrap();
    assert_eq!(setting.folder.tools(), None);
    setting.fetch().await.unwrap();
    assert!(setting.is_complete());
}

/// `/dev/full` answers every write as a full disk does.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_full_disk_is_a_failure() {
    let setting = Setting::new([Reply::File(chrome_zip())]).await;
    std::fs::create_dir_all(setting.folder.path()).unwrap();
    let part = setting.folder.path().join("chrome-1.2.3.zip.part");
    std::os::unix::fs::symlink("/dev/full", &part).unwrap();
    let error = setting.fetch().await.unwrap_err();
    assert!(matches!(error, DownloadError::DiskFull { .. }), "{error:?}");
    assert_eq!(
        error.to_string(),
        "There is not enough space on the disk for Chrome. Free some space and try again."
    );
    assert_eq!(setting.chrome.starts().len(), 1);

    std::fs::remove_file(part).unwrap();
    setting.fetch().await.unwrap();
    assert!(setting.is_complete());
}

#[tokio::test]
async fn an_unpacked_path_outside_the_folder_is_refused() {
    for name in ["../outside.exe", "/outside.exe", "a/../../outside.exe"] {
        let file = zip_of(&[("chrome-win64/chrome.exe", b"program"), (name, b"bad")]);
        let setting = Setting::expecting(&file, [Reply::File(file.clone())]).await;
        let error = setting.fetch().await.unwrap_err();
        assert!(
            matches!(&error, DownloadError::CannotUnpack { detail, .. }
                if detail.contains("outside.exe")),
            "{name}: {error:?}"
        );
        assert_eq!(setting.folder.tools(), None);
        let above = setting.folder.path().parent().unwrap();
        assert_eq!(names_in(above), ["tools"]);
        // Neither the file nor half of its contents stays.
        assert_eq!(setting.names(), ["ffmpeg-1.2.3.zip.part"]);
    }
}

#[tokio::test]
async fn a_file_without_the_program_is_refused() {
    let file = zip_of(&[("chrome-win64/readme.txt", b"no program")]);
    let setting = Setting::expecting(&file, [Reply::File(file.clone())]).await;
    let error = setting.fetch().await.unwrap_err();
    assert!(
        matches!(&error, DownloadError::CannotUnpack { detail, .. }
            if detail.contains("chrome.exe")),
        "{error:?}"
    );
}

/// FFmpeg comes with a player as large as itself, which nothing here uses.
#[tokio::test]
async fn a_file_that_is_not_needed_is_left_out() {
    let mut setting = Setting::new([Reply::File(chrome_zip())]).await;
    let unwanted = "chrome-win64/locales/Zoë.pak";
    setting.folder.pins.chrome.download.leave_out = vec![unwanted.into()];
    let tools = setting.fetch().await.unwrap();
    assert!(tools.chrome.is_file());
    assert!(
        !setting
            .folder
            .path()
            .join("chrome-1.2.3")
            .join(unwanted)
            .exists()
    );
}

/// Deleting can stop half-way, and what is left must not pass for a program that is ready.
#[tokio::test]
async fn an_older_version_gets_another_name_before_it_is_deleted() {
    let setting = Setting::new([Reply::File(chrome_zip())]).await;
    let path = setting.folder.path();
    // An earlier try to delete one stopped half-way too.
    for old in [
        "chrome-1.0.0",
        "chrome-1.0.0.deleting",
        "chrome-0.9.0.deleting",
    ] {
        std::fs::create_dir_all(path.join(old)).unwrap();
        std::fs::write(path.join(old).join("chrome.exe"), "old").unwrap();
    }
    setting.fetch().await.unwrap();
    assert!(setting.is_complete());
}

#[tokio::test]
async fn an_older_version_is_deleted_once_the_new_one_is_ready() {
    let setting = Setting::new([Reply::File(chrome_zip())]).await;
    let old = setting.folder.path().join("chrome-1.0.0");
    std::fs::create_dir_all(&old).unwrap();
    std::fs::write(old.join("chrome.exe"), "old").unwrap();
    std::fs::write(setting.folder.path().join("chrome-1.1.0.zip.part"), "old").unwrap();
    setting.fetch().await.unwrap();
    assert!(setting.is_complete());
}

/// Set for the copy of this test program that `the_systems_proxy_is_used` starts.
const PROXIED: &str = "MW_TEST_PROXIED_FOLDER";

#[tokio::test]
async fn the_systems_proxy_is_used() {
    let proxy = Server::start([Reply::File(ffmpeg_zip())]).await;
    let folder = tempfile::tempdir().unwrap();
    let mut program = tokio::process::Command::new(std::env::current_exe().unwrap());
    program
        .args(["--exact", "fetches_through_a_proxy", "--ignored"])
        .env(PROXIED, folder.path())
        .env("http_proxy", proxy.address.trim_end_matches("/file.zip"))
        .env_remove("no_proxy")
        .env_remove("NO_PROXY")
        .stdout(std::process::Stdio::null());
    let status = timeout(PATIENCE, program.status()).await.unwrap().unwrap();
    assert!(status.success());
    let asked = proxy.asked.lock().unwrap();
    assert_eq!(asked[0].0, "GET http://mw.invalid/file.zip HTTP/1.1");
}

#[tokio::test]
#[ignore = "the_systems_proxy_is_used runs this in a program of its own"]
async fn fetches_through_a_proxy() {
    let Some(folder) = std::env::var_os(PROXIED) else {
        return;
    };
    let file = ffmpeg_zip();
    let wanted = download("FFmpeg", "http://mw.invalid/file.zip", &file);
    let part = Path::new(&folder).join("file.part");
    Downloader::default()
        .fetch(&wanted, &part, |_| {})
        .await
        .unwrap();
    assert_eq!(std::fs::read(part).unwrap(), file);
}

/// The app runs this on any thread. It fails to compile if that stops being possible.
#[tokio::test]
async fn can_move_between_threads() {
    fn movable<T: Send>(future: T) -> T {
        future
    }
    let setting = Setting::new([Reply::File(chrome_zip())]).await;
    drop(movable(setting.folder.fetch(|_| {})));
}

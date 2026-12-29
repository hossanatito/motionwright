//! The programs that MotionWright's work needs, for every command that needs them: the helper,
//! and Chrome and FFmpeg, which are downloaded the first time the app runs.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use mw_runtime::{Fetching, Helper, ToolFolder, ToolPins, Tools};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio::sync::{Mutex, watch};

use crate::commands::setup::SetupState;
use crate::helper_host::HelperHost;

/// How often the window hears how far a download is.
const TELL_EVERY: Duration = Duration::from_millis(100);

/// The app's state has one, as `State<'_, Arc<Programs>>`. The errors are sentences for the user.
pub struct Programs {
    helper: Arc<HelperHost>,
    source: Source,
    now: watch::Sender<Now>,
    changes: UnboundedSender<SetupState>,
    /// Held while programs are being fetched.
    fetching: Mutex<()>,
}

struct Now {
    state: SetupState,
    /// There while the state is `Ready`.
    tools: Option<Tools>,
}

/// Where Chrome and FFmpeg come from.
pub enum Source {
    Downloads(Box<ToolFolder>),
    /// The files that three environment variables name.
    Named([(&'static str, Option<PathBuf>); 3]),
}

const NAMES: [&str; 3] = ["MW_CHROME_PATH", "MW_FFMPEG_PATH", "MW_FFPROBE_PATH"];

impl Source {
    /// The downloads are for Windows. Elsewhere, and in tests, the variables `MW_CHROME_PATH`,
    /// `MW_FFMPEG_PATH` and `MW_FFPROBE_PATH` stand in for them. On Windows they do so only if
    /// all three are set.
    pub fn of_this_computer(folder: &Path, var: impl Fn(&str) -> Option<OsString>) -> Source {
        let named = NAMES.map(|name| (name, var(name).map(PathBuf::from)));
        if cfg!(windows) && named.iter().any(|(_, path)| path.is_none()) {
            let folder = ToolFolder::new(folder.to_owned(), pins());
            return Source::Downloads(Box::new(folder));
        }
        Source::Named(named)
    }

    /// What there is now, without fetching anything.
    fn look(&self) -> Now {
        let (state, tools) = match self {
            Source::Downloads(folder) => match folder.tools() {
                Some(tools) => (SetupState::Ready, Some(tools)),
                None => {
                    let bytes = folder.bytes_needed();
                    (SetupState::Needed { bytes }, None)
                }
            },
            Source::Named(named) => match named_tools(named) {
                Ok(tools) => (SetupState::Ready, Some(tools)),
                Err(reason) => (SetupState::Failed { reason }, None),
            },
        };
        Now { state, tools }
    }
}

/// The downloads that `tools.json` names.
fn pins() -> ToolPins {
    // A test reads the same text, so this cannot fail in an app that was built.
    serde_json::from_str(include_str!("../tools.json")).expect("tools.json should be right")
}

fn named_tools(named: &[(&str, Option<PathBuf>); 3]) -> Result<Tools, String> {
    let file = |index: usize| {
        let (name, path) = &named[index];
        let path = path.clone().filter(|path| path.is_file());
        path.ok_or_else(|| {
            format!(
                "MotionWright does not download the programs it needs on this system. Set {name} \
                 to the full path of the program."
            )
        })
    };
    Ok(Tools {
        chrome: file(0)?,
        ffmpeg: file(1)?,
        ffprobe: file(2)?,
    })
}

/// What the other commands ask for.
impl Programs {
    /// The running helper, after waiting for one that is starting. It fails if the helper could
    /// not be started.
    ///
    /// Ask for it again for each piece of work, and do not keep it: when a helper stops, a new
    /// one takes its place, and the old one refuses all work.
    #[allow(dead_code, reason = "the commands that ask for it are still to come")]
    pub async fn helper(&self) -> Result<Arc<Helper>, String> {
        self.helper.helper().await
    }

    /// Where Chrome and FFmpeg are. It answers at once, and fails if they are not ready.
    pub fn tools(&self) -> Result<Tools, String> {
        self.tools_that_are_there().ok_or_else(|| {
            "MotionWright does not have all the programs it needs yet. Finish setting it up, and \
             try again."
                .into()
        })
    }

    /// Where Chrome and FFmpeg are, once they are ready. That can take until the user has them
    /// downloaded, so this is for work in the background and not for a command.
    #[allow(dead_code, reason = "the media commands use it")]
    pub async fn tools_when_ready(&self) -> Tools {
        let mut now = self.now.subscribe();
        loop {
            now.mark_unchanged();
            if let Some(tools) = self.tools_that_are_there() {
                return tools;
            }
            // `self` holds the sender, so this cannot fail.
            let _ = now.changed().await;
        }
    }
}

impl Programs {
    /// The receiver gets each new state of the set-up, in order.
    pub fn new(
        helper: Arc<HelperHost>,
        source: Source,
    ) -> (Programs, UnboundedReceiver<SetupState>) {
        let (changes, receiver) = unbounded_channel();
        let programs = Programs {
            helper,
            now: watch::Sender::new(source.look()),
            source,
            changes,
            fetching: Mutex::new(()),
        };
        (programs, receiver)
    }

    pub fn setup_state(&self) -> SetupState {
        self.now.borrow().state.clone()
    }

    /// Where the programs are, if they were ready and still are. They are looked at again each
    /// time, because antivirus software may have taken one away. The window is then told.
    fn tools_that_are_there(&self) -> Option<Tools> {
        let tools = self.now.borrow().tools.clone()?;
        let files = [&tools.chrome, &tools.ffmpeg, &tools.ffprobe];
        if files.iter().all(|file| file.is_file()) {
            return Some(tools);
        }
        log::warn!("A program that was there has gone");
        let new = self.source.look();
        self.change_if(|now| now.tools.as_ref() == Some(&tools), new);
        None
    }

    /// Fetches what is missing, unless that is under way already.
    pub async fn set_up(&self) {
        let Ok(_fetching) = self.fetching.try_lock() else {
            return;
        };
        if self.tools_that_are_there().is_some() {
            return;
        }
        let Source::Downloads(folder) = &self.source else {
            self.set(self.source.look());
            return;
        };
        let mut told = None::<(String, Instant)>;
        let fetched = folder.fetch(|step| {
            let state = match step {
                Fetching::Downloading { what, done, total } => {
                    let soon = told.as_ref().is_some_and(|(program, then)| {
                        *program == what && then.elapsed() < TELL_EVERY
                    });
                    if soon && done < total {
                        return;
                    }
                    told = Some((what.clone(), Instant::now()));
                    SetupState::Downloading { what, done, total }
                }
                Fetching::Checking => SetupState::Checking,
            };
            self.set(Now { state, tools: None });
        });
        let now = match fetched.await {
            Ok(tools) => Now {
                state: SetupState::Ready,
                tools: Some(tools),
            },
            Err(error) => {
                log::error!("The set-up failed: {error:?}");
                let reason = error.to_string();
                Now {
                    state: SetupState::Failed { reason },
                    tools: None,
                }
            }
        };
        self.set(now);
    }

    fn set(&self, new: Now) {
        self.change_if(|_| true, new);
    }

    /// Sends the change while the state is still locked, so that changes arrive in the order they
    /// happen.
    fn change_if(&self, wanted: impl FnOnce(&Now) -> bool, new: Now) {
        self.now.send_if_modified(|now| {
            if !wanted(now) {
                return false;
            }
            // This fails only if nobody listens.
            let _ = self.changes.send(new.state.clone());
            *now = new;
            true
        });
    }
}

#[cfg(test)]
mod tests {
    use std::io::{Cursor, Write};

    use mw_runtime::Downloader;
    use sha2::{Digest, Sha256};
    use zip::ZipWriter;
    use zip::write::SimpleFileOptions;

    use super::*;

    fn programs(source: Source) -> (Programs, UnboundedReceiver<SetupState>) {
        let (host, _) = HelperHost::new();
        Programs::new(Arc::new(host), source)
    }

    /// Each program that the app downloads has one exact address, size and checksum.
    #[test]
    fn every_download_is_pinned() {
        let pins = pins();
        let ffmpeg = [&pins.ffmpeg.ffmpeg, &pins.ffmpeg.ffprobe];
        for (download, programs) in [
            (&pins.chrome.download, &[&pins.chrome.program][..]),
            (&pins.ffmpeg.download, &ffmpeg),
        ] {
            let name = &download.name;
            let is_digest = download.sha256.len() == 64
                && download
                    .sha256
                    .chars()
                    .all(|digit| matches!(digit, '0'..='9' | 'a'..='f'));
            let is_finished = download.url.starts_with("https://")
                && download.url.contains(&download.version)
                && download.bytes > 0
                && is_digest
                && programs.iter().all(|program| program.ends_with(".exe"));
            assert!(is_finished, "{name} is not finished in tools.json");
        }
    }

    fn zip_with(files: &[&str]) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        let stored =
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for file in files {
            zip.start_file(*file, stored).unwrap();
            zip.write_all(b"a program").unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    /// The downloads, of which nothing can be fetched: they can only be put there by hand.
    fn unreachable_downloads(folder: &Path) -> (ToolFolder, [(&'static str, Vec<u8>); 2]) {
        let mut pins = pins();
        let files = [
            ("chrome-1.zip.part", zip_with(&["chrome.exe"])),
            (
                "ffmpeg-1.zip.part",
                zip_with(&["ffmpeg.exe", "ffprobe.exe"]),
            ),
        ];
        let downloads = [&mut pins.chrome.download, &mut pins.ffmpeg.download];
        for (download, (_, file)) in downloads.into_iter().zip(&files) {
            // Nothing listens on port 9.
            download.url = "http://127.0.0.1:9/".into();
            download.version = "1".into();
            download.bytes = file.len() as u64;
            let hash = Sha256::digest(file);
            download.sha256 = hash.iter().map(|byte| format!("{byte:02x}")).collect();
        }
        pins.chrome.program = "chrome.exe".into();
        pins.ffmpeg.ffmpeg = "ffmpeg.exe".into();
        pins.ffmpeg.ffprobe = "ffprobe.exe".into();
        let mut folder = ToolFolder::new(folder.to_owned(), pins);
        folder.downloader = Downloader {
            tries: 1,
            ..Downloader::default()
        };
        (folder, files)
    }

    fn all(changes: &mut UnboundedReceiver<SetupState>) -> Vec<SetupState> {
        std::iter::from_fn(|| changes.try_recv().ok()).collect()
    }

    #[tokio::test]
    async fn tells_how_the_set_up_goes_and_then_where_the_programs_are() {
        let temp = tempfile::tempdir().unwrap();
        let (folder, files) = unreachable_downloads(temp.path());
        let total = files.iter().map(|(_, file)| file.len() as u64).sum();
        let (programs, mut changes) = programs(Source::Downloads(Box::new(folder)));
        assert_eq!(programs.setup_state(), SetupState::Needed { bytes: total });
        assert_eq!(
            programs.tools().unwrap_err(),
            "MotionWright does not have all the programs it needs yet. Finish setting it up, \
             and try again."
        );

        programs.set_up().await;
        let reason = "Chrome could not be downloaded. Check your internet connection and try \
                      again.";
        let failed = SetupState::Failed {
            reason: reason.into(),
        };
        let downloading = |what: &str, done| SetupState::Downloading {
            what: what.into(),
            done,
            total,
        };
        assert_eq!(
            all(&mut changes),
            [downloading("Chrome", 0), failed.clone()]
        );
        assert_eq!(programs.setup_state(), failed);
        assert!(programs.tools().is_err());

        for (name, file) in &files {
            std::fs::write(temp.path().join(name), file).unwrap();
        }
        let (tools, ()) = tokio::join!(programs.tools_when_ready(), programs.set_up());
        assert_eq!(
            all(&mut changes),
            [
                downloading("Chrome", files[0].1.len() as u64),
                downloading("FFmpeg", total),
                SetupState::Checking,
                SetupState::Ready,
            ]
        );
        assert!(tools.chrome.is_file() && tools.ffmpeg.is_file() && tools.ffprobe.is_file());
        assert_eq!(programs.tools(), Ok(tools));

        // There is nothing left to do.
        programs.set_up().await;
        assert_eq!(all(&mut changes), []);
    }

    /// Antivirus software may take a program away, or a user may delete it.
    #[tokio::test]
    async fn a_program_that_has_gone_is_noticed_and_fetched_again() {
        let temp = tempfile::tempdir().unwrap();
        let (folder, files) = unreachable_downloads(temp.path());
        let put_there = |index: usize| {
            let (name, file) = &files[index];
            std::fs::write(temp.path().join(name), file).unwrap();
        };
        put_there(0);
        put_there(1);
        let (programs, mut changes) = programs(Source::Downloads(Box::new(folder)));
        programs.set_up().await;
        let tools = programs.tools().unwrap();
        all(&mut changes);

        // Whoever asks for the programs hears of it, and so does the window.
        std::fs::remove_file(&tools.chrome).unwrap();
        assert!(programs.tools().is_err());
        let bytes = files[0].1.len() as u64;
        assert_eq!(all(&mut changes), [SetupState::Needed { bytes }]);
        put_there(0);
        let (again, ()) = tokio::join!(programs.tools_when_ready(), programs.set_up());
        assert_eq!(again, tools);
        assert!(tools.chrome.is_file());
        all(&mut changes);

        // It is fetched also if nobody has asked for the programs in between.
        std::fs::remove_file(&tools.ffprobe).unwrap();
        put_there(1);
        programs.set_up().await;
        assert!(tools.ffprobe.is_file());
        assert_eq!(all(&mut changes).last(), Some(&SetupState::Ready));
    }

    #[tokio::test]
    async fn sets_up_only_once_at_a_time() {
        let temp = tempfile::tempdir().unwrap();
        let (folder, files) = unreachable_downloads(temp.path());
        for (name, file) in &files {
            std::fs::write(temp.path().join(name), file).unwrap();
        }
        let (programs, mut changes) = programs(Source::Downloads(Box::new(folder)));
        tokio::join!(programs.set_up(), programs.set_up());
        let ready = all(&mut changes);
        let ready = ready.iter().filter(|state| **state == SetupState::Ready);
        assert_eq!(ready.count(), 1);
    }

    #[tokio::test]
    async fn named_programs_stand_in_for_the_downloads() {
        let temp = tempfile::tempdir().unwrap();
        let path = |name: &str| temp.path().join(name);
        for name in NAMES {
            std::fs::write(path(name), "").unwrap();
        }
        let named = |name: &str| Some(path(name).into_os_string());
        let (ready, _) = programs(Source::of_this_computer(temp.path(), named));
        assert_eq!(ready.setup_state(), SetupState::Ready);
        let tools = Tools {
            chrome: path("MW_CHROME_PATH"),
            ffmpeg: path("MW_FFMPEG_PATH"),
            ffprobe: path("MW_FFPROBE_PATH"),
        };
        assert_eq!(ready.tools(), Ok(tools));

        // A name of nothing is told, and looked at again when the user tries again.
        std::fs::remove_file(path("MW_FFPROBE_PATH")).unwrap();
        let (programs, mut changes) = programs(Source::of_this_computer(temp.path(), named));
        let SetupState::Failed { reason } = programs.setup_state() else {
            panic!("{:?}", programs.setup_state());
        };
        assert!(reason.contains("Set MW_FFPROBE_PATH to"), "{reason}");
        std::fs::write(path("MW_FFPROBE_PATH"), "").unwrap();
        programs.set_up().await;
        assert_eq!(all(&mut changes), [SetupState::Ready]);
    }

    #[test]
    fn windows_downloads_unless_every_program_is_named() {
        let two = |name: &str| (name != "MW_CHROME_PATH").then(|| "a file".into());
        let source = Source::of_this_computer(Path::new("tools"), two);
        assert_eq!(matches!(source, Source::Downloads(_)), cfg!(windows));
    }

    /// Fetches what is missing as the app does, after putting files there for `except`.
    async fn really_fetch(pins: ToolPins, except: &[&str], folder: &Path) -> Tools {
        for file in except {
            let file = folder.join(file);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "").unwrap();
        }
        let folder = ToolFolder::new(folder.to_owned(), pins);
        folder.fetch(|_| {}).await.unwrap()
    }

    async fn output_of(program: &Path, args: &[&str]) -> String {
        let args = Vec::from_iter(args.iter().map(OsString::from));
        let mut output = String::new();
        mw_runtime::run_tool(program, &args, Default::default(), |line| {
            output += line;
            output += "\n";
        })
        .await
        .unwrap();
        output
    }

    #[tokio::test]
    #[ignore = "it downloads 129 MB; the CI workflow runs it"]
    async fn the_real_chrome_arrives_and_draws() {
        let mut pins = pins();
        pins.ffmpeg.download.version = "0".into();
        pins.ffmpeg.ffmpeg = "one.exe".into();
        pins.ffmpeg.ffprobe = "two.exe".into();
        let folder = tempfile::tempdir().unwrap();
        let except = ["ffmpeg-0/one.exe", "ffmpeg-0/two.exe"];
        let tools = really_fetch(pins, &except, folder.path()).await;
        if cfg!(windows) {
            let profile = format!(
                "--user-data-dir={}",
                folder.path().join("profile").display()
            );
            let page = "data:text/html,<p id=x></p><script>x.textContent=6*7</script>";
            let drawn = output_of(&tools.chrome, &[&profile, "--dump-dom", page]).await;
            assert!(drawn.contains("<p id=\"x\">42</p>"), "{drawn}");
        }
    }

    #[tokio::test]
    #[ignore = "it downloads 115 MB; the CI workflow runs it"]
    async fn the_real_ffmpeg_arrives_and_has_what_we_need() {
        let mut pins = pins();
        pins.chrome.download.version = "0".into();
        pins.chrome.program = "chrome.exe".into();
        let folder = tempfile::tempdir().unwrap();
        let tools = really_fetch(pins, &["chrome-0/chrome.exe"], folder.path()).await;
        // The licence has to stay with the programs. The player is left out.
        let programs = tools.ffmpeg.parent().unwrap();
        for file in ["LICENSE", "README.txt"] {
            assert!(programs.parent().unwrap().join(file).is_file(), "{file}");
        }
        assert_eq!(std::fs::read_dir(programs).unwrap().count(), 2);
        if cfg!(windows) {
            let encoders = output_of(&tools.ffmpeg, &["-hide_banner", "-encoders"]).await;
            // The last line has those that `mw-media` uses.
            let names = [
                "libvpx-vp9",
                "prores_ks",
                "aac",
                "libopus", //
                "libx264",
                "mjpeg",
                "png",
                "pcm_s16le",
                "rawvideo",
            ];
            for name in names {
                assert!(
                    encoders.contains(&format!(" {name} ")),
                    "no {name}: {encoders}"
                );
            }
            // What `mw-export` uses.
            let filters = output_of(&tools.ffmpeg, &["-hide_banner", "-filters"]).await;
            let names = "alphaextract alphamerge blend bwdif color crop extractplanes format fps \
                         lut lutyuv overlay premultiply scale sendcmd setparams setpts setsar \
                         metadata settb split tpad trim unpremultiply";
            for name in names.split_whitespace() {
                assert!(
                    filters.contains(&format!(" {name} ")),
                    "no {name}: {filters}"
                );
            }
            // Its filters are in a file, because Windows limits how long a command can be.
            let graph = folder.path().join("it's a graph.txt");
            std::fs::write(&graph, "color=s=16x16,trim=end_frame=1[out]").unwrap();
            let graph = format!("file:{}", graph.display());
            let drawn = [
                "-/filter_complex",
                &graph,
                "-map",
                "[out]",
                "-f",
                "framemd5",
                "-",
            ];
            let drawn = output_of(&tools.ffmpeg, &drawn).await;
            assert!(drawn.contains("0,          0,          0,"), "{drawn}");
            // What `mw-media` uses. A list of names can stand for one entry, as in `mov,mp4`.
            for (kind, names) in [
                (
                    "-filters",
                    "aformat apad aresample asetpts asettb atempo atrim bwdif format fps pan scale select \
                     setparams setpts setsar settb tile tonemap tpad zscale",
                ),
                ("-muxers", "framecrc image2pipe mp4 wav"),
                (
                    "-demuxers",
                    "mov matroska avi mpegts mpeg asf flv ogg wav w64 aiff caf mp3 aac flac amr \
                     dv gif apng png_pipe jpeg_pipe webp_pipe bmp_pipe",
                ),
                (
                    "-decoders",
                    "h264 hevc av1 vp9 vp8 mpeg4 mpeg2video prores mjpeg png webp bmp gif aac \
                     mp3float opus vorbis flac wmav2 pcm_s16le",
                ),
            ] {
                let list = output_of(&tools.ffmpeg, &["-hide_banner", kind]).await;
                let there: Vec<&str> = list
                    .lines()
                    .filter_map(|line| line.split_whitespace().nth(1))
                    .flat_map(|names| names.split(','))
                    .collect();
                for name in names.split_whitespace() {
                    assert!(there.contains(&name), "no {name} in {kind}: {list}");
                }
            }
            let decoders = output_of(&tools.ffmpeg, &["-hide_banner", "-decoders"]).await;
            assert!(decoders.contains(" libvpx-vp9 "), "{decoders}");
            let version = output_of(&tools.ffprobe, &["-version"]).await;
            assert!(version.starts_with("ffprobe version"), "{version}");
            assert_eq!(size_of_a_turned_png(&tools).await, (32, 64));
        }
    }

    /// The size of a grey PNG of 64 by 32 that says it was held upright. The window turns it, and
    /// so does the FFmpeg of the app, for the export. Older versions such as 6.1 do not.
    async fn size_of_a_turned_png(tools: &mw_runtime::Tools) -> (u32, u32) {
        let parts: [&[u8]; 4] = [
            b"\x89PNG\x0d\x0a\x1a\x0a\x00\x00\x00\x0dIHDR\x00\x00\x00@\x00\x00\x00 \x08\x00\x00\x00\x00\x87\xf6!X",
            b"\x00\x00\x00\x1aeXIfII*\x00\x08\x00\x00\x00\x01\x00\x12\x01\x03\x00\x01\x00\x00\x00\x06\x00\x00\x00\x00\x00\x00\x00\xb7H\x11)",
            b"\x00\x00\x00\x1fIDATx\xdach\xa0\x100\x8c\x1a0j\xc0\xa8\x01\xa3\x06\x8c\x1a0j\xc0\xa8\x01\xc3\xcd\x00\x00\xfb\xe0\x00=/\xc5)\xad",
            b"\x00\x00\x00\x00IEND\xaeB`\x82",
        ];
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("held.png");
        std::fs::write(&file, parts.concat()).unwrap();
        let found = mw_media::probe(tools, &file, &Default::default()).await;
        let found = found.unwrap();
        (found.width.unwrap(), found.height.unwrap())
    }
}

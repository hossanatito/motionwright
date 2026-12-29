//! The folder that holds the programs MotionWright downloads.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use tokio::task::spawn_blocking;

use crate::download::{Download, DownloadError, Downloader, arrived, unpack};
use crate::files;
use crate::tools::Tools;

/// The exact programs MotionWright needs, as `tools.json` names them. The paths are inside each
/// download.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ToolPins {
    pub chrome: ChromePin,
    pub ffmpeg: FfmpegPin,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ChromePin {
    #[serde(flatten)]
    pub download: Download,
    pub program: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct FfmpegPin {
    #[serde(flatten)]
    pub download: Download,
    pub ffmpeg: String,
    pub ffprobe: String,
}

/// How far `ToolFolder::fetch` is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Fetching {
    /// `what` is the name of a program. `done` and `total` are bytes, of all downloads together.
    Downloading { what: String, done: u64, total: u64 },
    /// The downloads are being checked and unpacked.
    Checking,
}

/// One of the downloads, with the names it goes by in the folder.
struct Item<'a> {
    download: &'a Download,
    programs: Vec<&'a str>,
    /// What has arrived of it.
    part: PathBuf,
    /// Where it is unpacked. The folder is there only if it is whole.
    folder: PathBuf,
}

impl Item<'_> {
    fn is_ready(&self) -> bool {
        self.programs
            .iter()
            .all(|program| self.folder.join(program).is_file())
    }
}

/// The programs in their folder. It belongs to MotionWright alone: whatever else is in it is
/// deleted once everything is ready.
pub struct ToolFolder {
    path: PathBuf,
    pub pins: ToolPins,
    pub downloader: Downloader,
}

impl ToolFolder {
    pub fn new(path: PathBuf, pins: ToolPins) -> ToolFolder {
        ToolFolder {
            path,
            pins,
            downloader: Downloader::default(),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Where the programs are, if all of them are ready.
    pub fn tools(&self) -> Option<Tools> {
        let [chrome, ffmpeg] = self.items();
        (chrome.is_ready() && ffmpeg.is_ready()).then(|| Tools {
            chrome: chrome.folder.join(&self.pins.chrome.program),
            ffmpeg: ffmpeg.folder.join(&self.pins.ffmpeg.ffmpeg),
            ffprobe: ffmpeg.folder.join(&self.pins.ffmpeg.ffprobe),
        })
    }

    /// How much is still to be downloaded.
    pub fn bytes_needed(&self) -> u64 {
        let items = self.items();
        let missing = items.iter().filter(|item| !item.is_ready());
        missing
            .map(|item| item.download.bytes - arrived(item.download, &item.part))
            .sum()
    }

    /// Fetches what is missing, carrying on from what an earlier try left. Dropping the future
    /// stops it. It must not run twice at the same time.
    pub async fn fetch(&self, mut told: impl FnMut(Fetching)) -> Result<Tools, DownloadError> {
        let items = self.items();
        let missing = Vec::from_iter(items.iter().filter(|item| !item.is_ready()));
        if let Some(first) = missing.first() {
            fs::create_dir_all(&self.path)
                .map_err(|error| DownloadError::saving(first.download, &error))?;
        }
        let total = missing.iter().map(|item| item.download.bytes).sum();
        let mut before = 0;
        for item in &missing {
            let have = |have| {
                told(Fetching::Downloading {
                    what: item.download.name.clone(),
                    done: before + have,
                    total,
                });
            };
            self.downloader
                .fetch(item.download, &item.part, have)
                .await?;
            before += item.download.bytes;
        }
        if !missing.is_empty() {
            told(Fetching::Checking);
        }
        for item in &missing {
            unpack(item.download, &item.part, &item.folder, &item.programs).await?;
        }
        let (path, keep) = (self.path.clone(), items.map(|item| item.folder));
        let clearing = spawn_blocking(move || delete_all_but(&path, &keep));
        // It fails only if the work panics, and then there is just more left to clear away.
        let _ = clearing.await;
        self.tools().ok_or_else(|| DownloadError::CannotSave {
            name: self.pins.chrome.download.name.clone(),
            detail: "A program was gone again at once.".into(),
        })
    }

    fn items(&self) -> [Item<'_>; 2] {
        let ToolPins { chrome, ffmpeg } = &self.pins;
        [
            self.item("chrome", &chrome.download, vec![&chrome.program]),
            self.item(
                "ffmpeg",
                &ffmpeg.download,
                vec![&ffmpeg.ffmpeg, &ffmpeg.ffprobe],
            ),
        ]
    }

    fn item<'a>(
        &self,
        short_name: &str,
        download: &'a Download,
        programs: Vec<&'a str>,
    ) -> Item<'a> {
        let name = format!("{short_name}-{}", download.version);
        Item {
            download,
            programs,
            part: self.path.join(format!("{name}.zip.part")),
            folder: self.path.join(name),
        }
    }
}

/// Clears away what earlier versions of the app left. What cannot be deleted now is tried again
/// after the next download.
fn delete_all_but(folder: &Path, keep: &[PathBuf]) {
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        let path = entry.path();
        if keep.contains(&path) {
            continue;
        }
        let deleted = if path.is_dir() {
            files::remove_folder(&path)
        } else {
            files::remove_file(&path)
        };
        if let Err(error) = deleted {
            log::warn!("{} could not be deleted: {error}", path.display());
        }
    }
}

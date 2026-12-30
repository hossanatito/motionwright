//! What exports keep in the project: the rendered graphics, in `.motionwright/cache/export/`. All
//! of it can be deleted at any time.
//!
//! A rendered graphic has a name made of two parts. The first comes from everything that changes
//! its look, so one that is there is always the right one. The second comes from the file itself,
//! so one that was damaged is noticed. Half a file never gets such a name.

use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use mw_project::{FrameRate, GRAPHIC_FILE, Graphic, SettingKind, SettingValue, is_graphic_file};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::ExportError;
use crate::files::{HELD, patiently, remove};
use crate::plan::Size;

/// Goes up when graphics have to be rendered again although nothing that `Recipe` names changed.
const VERSION: u32 = 1;

/// How the names of what an export leaves behind only after a crash begin.
const WORK: &str = "work-";
/// The same for the unfinished MP4 beside its final name, which also ends in its own way.
const PART: (&str, &str) = ("~motionwright-", ".part");

/// Long enough for antivirus software to let go of a file, and short enough that a cancel is
/// answered in time.
const A_MOMENT: Duration = Duration::from_millis(800);

/// The project's folder for exports.
#[derive(Debug, Clone)]
pub struct Cache {
    folder: PathBuf,
}

impl Cache {
    /// Makes the folder if it is not there, and deletes what an earlier export left half done. No
    /// other export of the project may be under way.
    pub fn open(project: &Path) -> io::Result<Cache> {
        let folder = project.join(".motionwright").join("cache").join("export");
        fs::create_dir_all(&folder)?;
        for entry in fs::read_dir(&folder)? {
            let entry = entry?;
            if !entry.file_name().to_string_lossy().starts_with(WORK) {
                continue;
            }
            let work = entry.path();
            let done = match unfinished(&work) {
                Some(part) => remove(&part, A_MOMENT),
                None => Ok(()),
            };
            // The note goes only after what it names, so that the next export can try again.
            if let Err(error) = done.and_then(|()| remove(&work, A_MOMENT)) {
                log::warn!(
                    "Files of an earlier export are still there: {:?}",
                    error.kind()
                );
            }
        }
        Ok(Cache { folder })
    }

    /// Finds a graphic that has been rendered. What is not as it was when it was kept is deleted.
    /// The whole file is read for that, which takes far less time than what is done with it next.
    pub fn rendered(&self, name: &str, cancel: &CancellationToken) -> io::Result<Option<PathBuf>> {
        for entry in fs::read_dir(&self.folder)? {
            let file = entry?.path();
            let found = file.file_stem().and_then(|stem| stem.to_str());
            let Some((of, content)) = found.and_then(|found| found.split_once('-')) else {
                continue;
            };
            if of != name {
                continue;
            }
            match digest_of(&file, cancel) {
                Ok(digest) if digest == content => return Ok(Some(file)),
                _ if cancel.is_cancelled() => return Err(io::ErrorKind::Interrupted.into()),
                _ => {
                    log::warn!("A graphic in the cache is damaged, so it is rendered again.");
                    // If it stays, it is still not used.
                    let _ = remove(&file, A_MOMENT);
                }
            }
        }
        Ok(None)
    }

    /// Keeps a graphic that has been rendered whole, and tells where.
    pub fn keep(&self, made: &Path, name: &str, cancel: &CancellationToken) -> io::Result<PathBuf> {
        let stop = || cancel.is_cancelled();
        sync(made, stop)?;
        let content = digest_of(made, cancel)?;
        let to = self.folder.join(format!("{name}-{content}.mov"));
        patiently(HELD, stop, || fs::rename(made, &to))?;
        Ok(to)
    }

    /// `to` is where the MP4 will be. Nothing is there yet: see `Work::begin`.
    pub fn work(&self, to: &Path) -> io::Result<Work> {
        let id = Uuid::new_v4().simple();
        let part = to.with_file_name(format!("{}{id}{}", PART.0, PART.1));
        let work = Work {
            folder: self.folder.join(format!("{WORK}{id}")),
            part,
        };
        fs::create_dir(&work.folder)?;
        // A path that is no Unicode cannot be noted. Then only a crash leaves something.
        if let Some(part) = work.part.to_str() {
            fs::write(work.folder.join(NOTE), part)?;
        }
        Ok(work)
    }
}

/// Whatever is written to a file is on the disk after this.
pub fn sync(file: &Path, stop: impl Fn() -> bool) -> io::Result<()> {
    // Windows wants to be allowed to write for it.
    patiently(HELD, stop, || File::options().write(true).open(file))?.sync_all()
}

/// Half of a digest is more than enough to tell files apart, and Windows likes short names.
fn hex(digest: &[u8]) -> String {
    let half = &digest[..16];
    half.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn digest_of(file: &Path, cancel: &CancellationToken) -> io::Result<String> {
    let mut file = patiently(HELD, || cancel.is_cancelled(), || File::open(file))?;
    let mut digest = Sha256::new();
    let mut buffer = vec![0; 1 << 18];
    loop {
        if cancel.is_cancelled() {
            return Err(io::ErrorKind::Interrupted.into());
        }
        let read = file.read(&mut buffer)?;
        if read == 0 {
            return Ok(hex(&digest.finalize()));
        }
        digest.update(&buffer[..read]);
    }
}

/// Names the unfinished MP4, in the folder of the export that makes it.
const NOTE: &str = "unfinished.txt";

/// The unfinished MP4 of an export that never ended. Nothing else is ever named, whatever the note
/// says.
fn unfinished(work: &Path) -> Option<PathBuf> {
    let part = PathBuf::from(fs::read_to_string(work.join(NOTE)).ok()?);
    let name = part.file_name()?.to_str()?;
    let id = name.strip_prefix(PART.0)?.strip_suffix(PART.1)?;
    let is_ours = Uuid::try_parse(id).is_ok() && work.ends_with(format!("{WORK}{id}"));
    is_ours.then_some(part)
}

/// The files of one export that are gone when it ends, however it ends.
#[derive(Debug)]
pub struct Work {
    pub folder: PathBuf,
    /// The MP4 while it is being written, beside its final name.
    pub part: PathBuf,
}

impl Work {
    /// Makes the empty MP4 beside its final name, so that a place where that cannot be is found
    /// before any work is done.
    pub fn begin(&self) -> io::Result<()> {
        File::create_new(&self.part).map(drop)
    }

    /// Deletes everything. It may wait a moment for files that are still held.
    pub fn clear(&self) {
        self.clear_within(A_MOMENT);
    }

    fn clear_within(&self, most: Duration) {
        if let Err(error) = remove(&self.part, most).and_then(|()| remove(&self.folder, most)) {
            log::warn!("Files of this export are still there: {:?}", error.kind());
        }
    }
}

impl Drop for Work {
    /// If the export was dropped half way, as when the app closes. What cannot be deleted at once
    /// is deleted by the next export.
    fn drop(&mut self) {
        self.clear_within(Duration::ZERO);
    }
}

/// What a graphic is rendered with, besides what is in its folder.
pub struct Recipe<'a> {
    pub graphic: &'a Graphic,
    /// What the engine says of itself, with its versions.
    pub engine: &'a Value,
    /// The programs that draw it.
    pub context: &'a Value,
    pub size: Size,
    pub scale: u32,
    pub frame_rate: FrameRate,
}

/// Copies a graphic to a folder of its own, so that a change during the export does not get into
/// it. The answer is the name under which it is kept once it is rendered.
pub fn copy_graphic(
    recipe: &Recipe,
    project: &Path,
    from: &Path,
    to: &Path,
    cancel: &CancellationToken,
) -> Result<String, ExportError> {
    let graphic = recipe.graphic;
    let mut all = Sha256::new();
    let text = json!({
        "version": VERSION,
        "app": env!("CARGO_PKG_VERSION"),
        "engine": recipe.engine,
        "programs": recipe.context,
        "length": graphic.length,
        "settings": graphic.settings,
        "values": graphic.values,
        "size": [recipe.size.width, recipe.size.height],
        "scale": recipe.scale,
        "frameRate": recipe.frame_rate,
        "format": "prores4444",
    });
    add(&mut all, text.to_string().as_bytes());

    fs::create_dir_all(to).map_err(ExportError::in_project)?;
    let mut copying = Copying {
        all,
        cancel,
        name: &graphic.name,
    };
    copying.folder(from, to, "")?;
    // An engine may read this too. It is what the timeline had when the export started.
    let own = serde_json::to_vec_pretty(graphic).unwrap_or_default();
    fs::write(to.join(GRAPHIC_FILE), own).map_err(ExportError::in_project)?;

    // The pictures that its settings name.
    for setting in &graphic.settings {
        let SettingKind::Image { .. } = setting.kind else {
            continue;
        };
        if let Some(SettingValue::Text(picture)) = graphic.value(&setting.id)
            && picture.starts_with("media/")
        {
            // If it is not there, the engine says so.
            if let Ok(mut file) = copying.open(&project.join(&picture)) {
                let digest = copying.file(&mut file, &mut io::sink())?;
                add(&mut copying.all, picture.as_bytes());
                add(&mut copying.all, &digest);
            }
        }
    }
    Ok(hex(&copying.all.finalize()))
}

/// With its length, so that two parts never look like two others.
fn add(all: &mut Sha256, part: &[u8]) {
    all.update((part.len() as u64).to_le_bytes());
    all.update(part);
}

struct Copying<'a> {
    all: Sha256,
    cancel: &'a CancellationToken,
    /// The graphic's name, for the user.
    name: &'a str,
}

impl Copying<'_> {
    fn folder(&mut self, from: &Path, to: &Path, inside: &str) -> Result<(), ExportError> {
        let entries =
            fs::read_dir(from).and_then(|entries| entries.collect::<io::Result<Vec<_>>>());
        let mut entries = entries.map_err(|_| self.unreadable())?;
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let name = entry.file_name();
            // A save can be under way, so these come and go. The copy gets one of its own.
            if inside.is_empty() && name.to_str().is_some_and(is_graphic_file) {
                continue;
            }
            let (from, to) = (entry.path(), to.join(&name));
            let path = format!("{inside}/{}", name.to_string_lossy());
            let kind = entry.file_type().map_err(|_| self.unreadable())?;
            // A link could lead to files that have nothing to do with the project.
            if kind.is_dir() {
                fs::create_dir(&to).map_err(ExportError::in_project)?;
                self.folder(&from, &to, &path)?;
            } else if kind.is_file() {
                let mut from = self.open(&from).map_err(|_| self.unreadable())?;
                let mut to = File::create(&to).map_err(ExportError::in_project)?;
                let digest = self.file(&mut from, &mut to)?;
                add(&mut self.all, path.as_bytes());
                add(&mut self.all, &digest);
            }
        }
        Ok(())
    }

    fn open(&self, file: &Path) -> io::Result<File> {
        patiently(HELD, || self.cancel.is_cancelled(), || File::open(file))
    }

    /// Copies a file, and gives the digest of what is in it.
    fn file(&self, from: &mut File, to: &mut impl Write) -> Result<[u8; 32], ExportError> {
        let mut digest = Sha256::new();
        let mut buffer = vec![0; 1 << 16];
        loop {
            if self.cancel.is_cancelled() {
                return Err(ExportError::Cancelled);
            }
            let read = from.read(&mut buffer).map_err(|_| self.unreadable())?;
            if read == 0 {
                return Ok(digest.finalize().into());
            }
            digest.update(&buffer[..read]);
            let written = to.write_all(&buffer[..read]);
            written.map_err(ExportError::in_project)?;
        }
    }

    fn unreadable(&self) -> ExportError {
        ExportError::Graphic {
            name: self.name.to_owned(),
            reason: "Its files could not be read.".into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_note_only_ever_names_the_unfinished_file_of_its_own_export() {
        let project = tempfile::tempdir().unwrap();
        let cache = Cache::open(project.path()).unwrap();
        let precious = project.path().join("precious.mp4");
        let work = cache.work(&precious).unwrap();
        assert_eq!(unfinished(&work.folder), Some(work.part.clone()));

        let other = cache.work(&precious).unwrap();
        for lie in [&precious, &other.part, Path::new(""), Path::new("/")] {
            fs::write(work.folder.join(NOTE), lie.to_str().unwrap()).unwrap();
            assert_eq!(unfinished(&work.folder), None, "{lie:?}");
        }
    }
}

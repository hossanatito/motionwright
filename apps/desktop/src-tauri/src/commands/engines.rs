//! What every call to an engine needs besides its request: the programs and folders that the app
//! lends it.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use mw_project::FileLock;
use mw_runtime::{Tools, files, plain_path};
use serde_json::{Value, json};
use tauri::{Manager, Wry};
use tokio::sync::watch;

use super::project::in_background;

/// What the name of a work folder of an earlier run ends with.
const OLD: &str = "deleting";

/// The folders that engines work with. The app's state has one, as `State<'_, Arc<Engines>>`.
pub struct Engines {
    fonts: PathBuf,
    work: PathBuf,
    /// Whether what an earlier run left in the work folder is out of the way.
    is_clear: watch::Sender<bool>,
    /// Held as long as the app runs. Only the copy of the app that has it clears the work folder.
    lock: OnceLock<FileLock>,
}

impl Engines {
    /// `fonts` is the folder of the fonts that the app ships. `work` can be used once
    /// `clear_away` has been called.
    fn new(fonts: PathBuf, work: PathBuf) -> Engines {
        Engines {
            fonts,
            work,
            is_clear: watch::Sender::new(false),
            lock: OnceLock::new(),
        }
    }

    /// The `ctx` of a request to the helper, from `Programs::tools`. The folders in it are there.
    /// The error is a sentence for the user.
    pub async fn context(&self, tools: &Tools) -> Result<Value, String> {
        let work = self.work_folder().await?;
        let fonts = if self.fonts.is_dir() {
            self.fonts.clone()
        } else {
            made(work.join("no-fonts")).await?
        };
        Ok(json!({
            "chromePath": as_text(&tools.chrome)?,
            "ffmpegPath": as_text(&tools.ffmpeg)?,
            "ffprobePath": as_text(&tools.ffprobe)?,
            "fontsDir": as_text(&fonts)?,
            "workDir": as_text(&work)?,
        }))
    }

    /// The folder for temporary files, for whoever needs one that is cleared when the app starts.
    pub async fn work_folder(&self) -> Result<PathBuf, String> {
        // `self` holds the sender, so this cannot fail.
        let _ = self.is_clear.subscribe().wait_for(|clear| *clear).await;
        made(self.work.clone()).await
    }

    /// Whether this copy of the app has the work folder's lock now.
    fn take_lock(&self) -> io::Result<bool> {
        if let Some(folder) = self.work.parent() {
            fs::create_dir_all(folder)?;
        }
        let Some(lock) = FileLock::take(&self.work.with_added_extension("lock"))? else {
            return Ok(false);
        };
        Ok(self.lock.set(lock).is_ok())
    }

    /// Deletes what an earlier run of the app left in the work folder, which can be gigabytes if
    /// it was ended by force. The old folder is moved aside first, and work waits for that alone.
    /// Call it once. It does nothing while another copy of the app has the lock: one that runs as
    /// administrator does not take the place of this one, nor this one of it.
    fn clear_away(&self) {
        let is_ours = self.take_lock().unwrap_or_else(|error| {
            log::warn!("The work folder could not be locked: {:?}", error.kind());
            false
        });
        if is_ours && let Err(error) = set_aside(&self.work) {
            log::warn!("The old work folder could not be moved: {:?}", error.kind());
        }
        self.is_clear.send_replace(true);
        if !is_ours {
            return;
        }
        for folder in old_ones(&self.work) {
            if let Err(error) = files::remove_folder(&folder) {
                // The next start tries again.
                log::warn!(
                    "An old work folder could not be deleted: {:?}",
                    error.kind()
                );
            }
        }
    }
}

fn set_aside(work: &Path) -> io::Result<()> {
    if !work.exists() {
        return Ok(());
    }
    // One of these names is taken if a deletion was cut short.
    let names = (1..).map(|number| work.with_added_extension(format!("{number}.{OLD}")));
    let mut free = names.filter(|name| !name.exists());
    files::rename(work, &free.next().expect("numbers do not run out"))
}

/// The folders beside `work` that were set aside, in this run or an earlier one.
fn old_ones(work: &Path) -> Vec<PathBuf> {
    let (Some(parent), Some(name)) = (work.parent(), work.file_name()) else {
        return Vec::new();
    };
    let start = format!("{}.", name.to_string_lossy());
    let is_old = |path: &PathBuf| {
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        name.strip_prefix(&start)
            .and_then(|rest| rest.strip_suffix(OLD)?.strip_suffix('.'))
            .is_some_and(|number| number.parse::<u32>().is_ok())
    };
    let entries = fs::read_dir(parent).into_iter().flatten().flatten();
    entries.map(|entry| entry.path()).filter(is_old).collect()
}

/// The folder, made if it is not there.
async fn made(folder: PathBuf) -> Result<PathBuf, String> {
    in_background(move || match fs::create_dir_all(&folder) {
        Ok(()) => Ok(folder),
        Err(error) => {
            log::error!("A work folder could not be made: {:?}", error.kind());
            Err(format!(
                "MotionWright could not make a folder to work in. {}",
                sentence(&error)
            ))
        }
    })
    .await
}

/// The path as an engine gets it. JSON cannot hold every path that a disk can.
pub(super) fn as_text(path: &Path) -> Result<String, String> {
    let text = plain_path(path).into_os_string().into_string();
    text.map_err(|_| "A folder that MotionWright needs has a name that cannot be used.".into())
}

/// What the user can do about trouble with the disk.
pub(super) fn sentence(error: &io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => {
            "The disk is full. Make some room on it."
        }
        io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem => {
            "MotionWright may not change this folder, or another program is using it."
        }
        _ => "The disk reported an error.",
    }
}

pub fn prepare(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    let plugin = tauri::plugin::Builder::<Wry>::new("engines").setup(|app, _| {
        // A second copy of the app has ended by now: see `project::prepare`.
        let paths = app.path();
        let fonts = paths.resource_dir()?.join("runtime").join("fonts");
        let work = paths.app_local_data_dir()?.join("work");
        if !fonts.is_dir() {
            log::warn!("The fonts for graphics are not there");
        }
        let engines = Arc::new(Engines::new(fonts, work));
        app.manage(engines.clone());
        tauri::async_runtime::spawn_blocking(move || engines.clear_away());
        Ok(())
    });
    builder.plugin(plugin.build())
}

#[cfg(test)]
pub(super) mod tests {
    use std::time::Duration;

    use tempfile::TempDir;
    use tokio::time::timeout;

    use super::*;

    /// Folders in a test's own folder, ready to be used.
    pub fn engines_in(folder: &Path) -> Engines {
        let engines = Engines::new(folder.join("fonts"), folder.join("work"));
        engines.clear_away();
        engines
    }

    fn tools() -> Tools {
        Tools {
            chrome: "/programs/chrome".into(),
            ffmpeg: "/programs/ffmpeg".into(),
            ffprobe: "/programs/ffprobe".into(),
        }
    }

    fn names_in(folder: &TempDir) -> Vec<String> {
        let entries = fs::read_dir(folder.path()).unwrap();
        let names = entries.map(|entry| entry.unwrap().file_name().into_string().unwrap());
        let mut names: Vec<_> = names.collect();
        names.sort();
        names
    }

    #[tokio::test]
    async fn an_engine_gets_the_programs_and_folders_that_are_there() {
        let folder = tempfile::tempdir().unwrap();
        let engines = engines_in(folder.path());
        let work = folder.path().join("work");
        let context = engines.context(&tools()).await.unwrap();
        // The fonts may not be shipped yet.
        assert_eq!(
            context,
            json!({
                "chromePath": "/programs/chrome",
                "ffmpegPath": "/programs/ffmpeg",
                "ffprobePath": "/programs/ffprobe",
                "fontsDir": work.join("no-fonts"),
                "workDir": work,
            })
        );
        assert_eq!(fs::read_dir(work.join("no-fonts")).unwrap().count(), 0);

        let fonts = folder.path().join("fonts");
        fs::create_dir(&fonts).unwrap();
        let context = engines.context(&tools()).await.unwrap();
        assert_eq!(context["fontsDir"], json!(fonts));
    }

    #[test]
    fn paths_are_given_in_the_form_that_every_program_knows() {
        // Tauri reports where the app is installed in this form.
        let long = Path::new(r"\\?\C:\Program Files\MotionWright\runtime\fonts");
        let plain = r"C:\Program Files\MotionWright\runtime\fonts";
        assert_eq!(as_text(long).unwrap(), plain);
    }

    #[tokio::test]
    async fn what_an_earlier_run_left_is_deleted_and_nothing_else() {
        let folder = tempfile::tempdir().unwrap();
        // The second was left by a run that ended while it deleted.
        for left in ["work", "work.1.deleting", "work.old", "workshop", "logs"] {
            fs::create_dir_all(folder.path().join(left).join("job-1")).unwrap();
            fs::write(folder.path().join(left).join("job-1/frame.png"), "old").unwrap();
        }
        let engines = engines_in(folder.path());
        assert_eq!(
            names_in(&folder),
            ["logs", "work.lock", "work.old", "workshop"]
        );

        let work = engines.work_folder().await.unwrap();
        assert_eq!(fs::read_dir(work).unwrap().count(), 0);
    }

    /// As when the first runs as administrator, which hides it from the second.
    #[tokio::test]
    async fn a_second_copy_of_the_app_leaves_the_work_of_the_first_alone() {
        let folder = tempfile::tempdir().unwrap();
        let first = engines_in(folder.path());
        let file = first.work_folder().await.unwrap().join("frame.png");
        fs::write(&file, "in use").unwrap();

        let second = engines_in(folder.path());
        assert!(file.is_file());
        // It can work all the same.
        second.work_folder().await.unwrap();
        drop(second);
        drop(engines_in(folder.path()));
        assert!(file.is_file());

        drop(first);
        engines_in(folder.path());
        assert!(!file.exists());
    }

    #[tokio::test]
    async fn work_waits_until_the_old_folder_is_out_of_the_way() {
        let folder = tempfile::tempdir().unwrap();
        fs::create_dir_all(folder.path().join("work/old")).unwrap();
        let engines = Engines::new("fonts".into(), folder.path().join("work"));
        let early = timeout(Duration::from_millis(100), engines.work_folder()).await;
        assert!(early.is_err(), "it should wait");

        let engines = Arc::new(engines);
        let asked = tokio::spawn({
            let engines = engines.clone();
            async move {
                let work = engines.work_folder().await.unwrap();
                fs::write(work.join("new"), "").unwrap();
            }
        });
        tokio::task::spawn_blocking(move || engines.clear_away())
            .await
            .unwrap();
        asked.await.unwrap();
        assert_eq!(names_in(&folder), ["work", "work.lock"]);
        assert!(folder.path().join("work/new").is_file());
        assert!(!folder.path().join("work/old").exists());
    }
}

//! `.motionwright/cache/media/`, where everything that is made of the imported files goes.
//!
//! The name of a file there says of what and how it was made: 32 digits for the source's content,
//! then the recipe. So a changed source or a changed recipe never finds an old file, and all of it
//! can be deleted at any time. A file gets its name only once it is whole and on the disk.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError, Weak};
use std::time::{Duration, UNIX_EPOCH};

use mw_runtime::Tools;
use sha2::{Digest, Sha256};
use tokio::task::spawn_blocking;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::MediaError;
use crate::ffmpeg::Lane;
use crate::room::Room;

/// From the project's folder, with `/` separators.
pub(crate) const CACHE: &str = ".motionwright/cache";
const FOLDER: &str = "media";
/// What the name of a file ends with while it is written.
const PART: &str = "part";

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Runs work that waits for the disk.
pub(crate) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, MediaError> + Send + 'static,
) -> Result<T, MediaError> {
    // It fails only if the work panics or the app is ending.
    let done = spawn_blocking(work).await;
    done.unwrap_or(Err(MediaError::CannotRead(io::ErrorKind::Other)))
}

pub(crate) fn folder_of(project: &Path) -> PathBuf {
    project.join(CACHE).join(FOLDER)
}

/// What a name in the cache begins with: it stands for the content of a file.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct Content(String);

impl Content {
    /// The path of what is made of this content by a recipe.
    pub(crate) fn made(&self, project: &Path, recipe: &str) -> PathBuf {
        folder_of(project).join(self.name(recipe))
    }

    pub(crate) fn name(&self, recipe: &str) -> String {
        format!("{}-{recipe}", self.0)
    }

    /// Deletes everything that was made of it.
    pub(crate) fn forget(&self, project: &Path) {
        let Ok(files) = fs::read_dir(folder_of(project)) else {
            return;
        };
        for file in files.flatten() {
            let name = file.file_name();
            if name.to_string_lossy().starts_with(&format!("{}-", self.0)) {
                // One that stays only takes up room.
                let _ = fs::remove_file(file.path());
            }
        }
    }
}

/// Works out what stands for a file's content, while it is read.
#[derive(Default)]
pub(crate) struct Reading(Sha256);

impl Reading {
    pub(crate) fn add(&mut self, bytes: &[u8]) {
        self.0.update(bytes);
    }

    pub(crate) fn finish(self) -> Content {
        Content(short(self.0))
    }
}

/// 128 bits are plenty to tell a project's files apart, and keep the names short.
fn short(hash: Sha256) -> String {
    let hash = hash.finalize();
    hash.iter()
        .take(16)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Reads a whole file. This can take long.
fn read_content(file: &Path, cancel: &CancellationToken) -> Result<Content, MediaError> {
    let mut file = File::open(file).map_err(MediaError::reading)?;
    let mut reading = Reading::default();
    let mut buffer = vec![0; 1 << 20];
    loop {
        if cancel.is_cancelled() {
            return Err(MediaError::Cancelled);
        }
        match file.read(&mut buffer).map_err(MediaError::reading)? {
            0 => return Ok(reading.finish()),
            read => reading.add(&buffer[..read]),
        }
    }
}

/// Stands for one version of a file on the disk: its name, size and time. It is quick to work
/// out, and other when the file has been changed.
pub(crate) fn stamp(name: &str, file: &Path) -> io::Result<String> {
    let found = fs::metadata(file)?;
    if !found.is_file() {
        return Err(io::ErrorKind::NotFound.into());
    }
    let changed = found.modified()?.duration_since(UNIX_EPOCH);
    let changed = changed.map_or(0, |time| time.as_nanos());
    let mut hash = Sha256::new();
    hash.update(format!("{name}\n{}\n{changed}", found.len()));
    Ok(short(hash))
}

/// The note of what a version of a file holds, so that it is not read again each time.
fn note_of(project: &Path, stamp: &str) -> PathBuf {
    folder_of(project).join(format!("{stamp}.content"))
}

/// What a file of the project holds, if that is known without reading it. `name` is its path
/// from the project's folder.
pub(crate) fn known_content(project: &Path, name: &str) -> Option<Content> {
    let stamp = stamp(name, &project.join(name)).ok()?;
    let content = fs::read_to_string(note_of(project, &stamp)).ok()?;
    let is_right = content.len() == 32 && content.chars().all(|c| c.is_ascii_hexdigit());
    is_right.then_some(Content(content))
}

pub(crate) fn note_content(project: &Path, name: &str, content: &Content) -> io::Result<()> {
    note(project, &stamp(name, &project.join(name))?, content)
}

fn note(project: &Path, stamp: &str, content: &Content) -> io::Result<()> {
    let temp = Temp::new(project)?;
    fs::write(temp.path(), &content.0)?;
    temp.keep(&note_of(project, stamp))
}

/// What a file of the project holds. If that is not known yet the file is read, which can take
/// long.
pub(crate) fn content(
    project: &Path,
    name: &str,
    cancel: &CancellationToken,
) -> Result<Content, MediaError> {
    if let Some(known) = known_content(project, name) {
        return Ok(known);
    }
    content_of_one_version(project, name, |file| read_content(file, cancel))
}

/// How often a file is read again that changes all the time.
const TRIES: u32 = 5;

/// Reads the file with `read`, and once more if it was changed meanwhile. Otherwise the new version
/// could be taken for the old one for ever.
fn content_of_one_version(
    project: &Path,
    name: &str,
    mut read: impl FnMut(&Path) -> Result<Content, MediaError>,
) -> Result<Content, MediaError> {
    let file = project.join(name);
    for _ in 0..TRIES {
        let before = stamp(name, &file).map_err(MediaError::reading)?;
        let content = read(&file)?;
        if stamp(name, &file).map_err(MediaError::reading)? == before {
            note(project, &before, &content).map_err(MediaError::writing)?;
            return Ok(content);
        }
    }
    Err(MediaError::CannotRead(io::ErrorKind::ResourceBusy))
}

/// What a file outside the project holds.
pub(crate) fn content_outside(
    file: &Path,
    cancel: &CancellationToken,
) -> Result<Content, MediaError> {
    read_content(file, cancel)
}

/// The files that this app is writing at the moment.
static WRITING: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Mutex::default);

/// A file that is being written. It has a name that never counts, and goes away unless it is
/// kept in the end.
pub(crate) struct Temp(PathBuf);

impl Temp {
    pub(crate) fn new(project: &Path) -> io::Result<Temp> {
        let folder = folder_of(project);
        if !project.is_dir() {
            // Such as when a stick was pulled. Nothing is made in its place.
            return Err(io::ErrorKind::NotFound.into());
        }
        // Each folder on the way is made, and none may be a link, which could lead out of the
        // project.
        let mut place = project.to_owned();
        for part in CACHE.split('/').chain([FOLDER]) {
            place.push(part);
            if !place.exists() {
                fs::create_dir_all(&place)?;
            }
            if fs::symlink_metadata(&place)?.is_symlink() {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
        }
        let temp = Temp(folder.join(format!("{}.{PART}", Uuid::new_v4())));
        lock(&WRITING).insert(temp.0.clone());
        Ok(temp)
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }

    /// Gives the file its name, in the place of any other, once all of it is on the disk. This
    /// can take a while.
    pub(crate) fn keep(self, to: &Path) -> io::Result<()> {
        // Otherwise a power cut could leave the name with half of the file. No test fails without
        // this, because only a power cut tells.
        OpenOptions::new().write(true).open(&self.0)?.sync_all()?;
        mw_runtime::rename_patiently(&self.0, to)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        // It is gone if it was kept. If another program holds it, the next opening deletes it.
        let _ = fs::remove_file(&self.0);
        lock(&WRITING).remove(&self.0);
    }
}

/// Deletes what a crash has left half written. The project has to be open here, so that no
/// other app writes in it.
pub(crate) fn clean_up(project: &Path) {
    let Ok(files) = fs::read_dir(folder_of(project)) else {
        return;
    };
    for file in files.flatten() {
        let path = file.path();
        let is_part = path.extension().is_some_and(|end| end == PART);
        if is_part && !lock(&WRITING).contains(&path) {
            // The next opening tries again.
            let _ = fs::remove_file(path);
        }
    }
}

/// What two pieces of work would make at the same time is made once.
fn turn(to: &Path) -> Arc<tokio::sync::Mutex<()>> {
    type Turns = HashMap<PathBuf, Weak<tokio::sync::Mutex<()>>>;
    static TURNS: LazyLock<Mutex<Turns>> = LazyLock::new(Mutex::default);
    let mut turns = lock(&TURNS);
    turns.retain(|_, turn| turn.strong_count() > 0);
    if let Some(turn) = turns.get(to).and_then(Weak::upgrade) {
        return turn;
    }
    let turn = Arc::default();
    turns.insert(to.to_owned(), Arc::downgrade(&turn));
    turn
}

/// What everything that makes a file for a project needs.
pub(crate) struct Work<'a> {
    pub tools: &'a Tools,
    pub project: &'a Path,
    pub room: &'a Room,
    pub cancel: &'a CancellationToken,
}

/// How often the disk is looked at while something is written.
const LOOK_EVERY: Duration = Duration::from_secs(1);

/// Makes a file of the cache, unless it is there already. `make` writes it to the path that it
/// is given, and stops with the token; the file gets its own name when that has gone well.
/// `expected` is about how many bytes it takes.
pub(crate) async fn make<Making: Future<Output = Result<(), MediaError>> + Send>(
    work: &Work<'_>,
    to: PathBuf,
    lane: &'static Lane,
    expected: u64,
    make: impl FnOnce(PathBuf, CancellationToken) -> Making + Send,
) -> Result<PathBuf, MediaError> {
    let made = make_in_lane(work, to, lane, expected, make).await;
    work.room.written(expected);
    made
}

async fn make_in_lane<Making: Future<Output = Result<(), MediaError>> + Send>(
    work: &Work<'_>,
    to: PathBuf,
    lane: &'static Lane,
    expected: u64,
    make: impl FnOnce(PathBuf, CancellationToken) -> Making + Send,
) -> Result<PathBuf, MediaError> {
    let Work {
        project,
        room,
        cancel,
        ..
    } = *work;
    if to.is_file() {
        return Ok(to);
    }
    // The lane comes first. So whoever holds the turn is at work, and not waiting in a queue.
    let _lane = lane.enter(cancel).await?;
    let turn = turn(&to);
    let _turn = tokio::select! {
        biased;
        () = cancel.cancelled() => return Err(MediaError::Cancelled),
        turn = turn.lock() => turn,
    };
    if to.is_file() {
        return Ok(to);
    }
    let folder = project.to_owned();
    let temp = blocking(move || Temp::new(&folder).map_err(MediaError::writing)).await?;
    room.write(temp.path(), expected)?;
    let stop = cancel.child_token();
    let making = make(temp.path().to_owned(), stop.clone());
    let watching = async {
        while !room.is_used_up() {
            tokio::time::sleep(LOOK_EVERY).await;
        }
        stop.cancel();
        // The program is waited for, so that nothing holds the file any more.
        std::future::pending::<()>().await;
    };
    let made = tokio::select! {
        made = making => made,
        () = watching => Ok(()),
    };
    // What was stopped is not whole, even if it does not say so.
    if stop.is_cancelled() && !cancel.is_cancelled() {
        return Err(MediaError::DiskFull);
    }
    made?;
    if cancel.is_cancelled() {
        return Err(MediaError::Cancelled);
    }
    blocking(move || {
        temp.keep(&to).map_err(MediaError::writing)?;
        Ok(to)
    })
    .await
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU32, Ordering};

    use super::*;
    use crate::pretend_free_space;
    use crate::room::SPARE;

    fn names(project: &Path) -> Vec<String> {
        let files = fs::read_dir(folder_of(project)).unwrap().flatten();
        let mut names: Vec<_> = files
            .map(|file| file.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn a_changed_file_is_read_again_and_an_unchanged_one_is_not() {
        let project = tempfile::tempdir().unwrap();
        let project = project.path();
        fs::create_dir(project.join("media")).unwrap();
        let file = project.join("media/a.mp4");
        fs::write(&file, "one").unwrap();
        let go = CancellationToken::new();
        assert_eq!(known_content(project, "media/a.mp4"), None);
        let one = content(project, "media/a.mp4", &go).unwrap();
        assert_eq!(known_content(project, "media/a.mp4"), Some(one.clone()));
        fs::write(&file, "another").unwrap();
        assert_eq!(known_content(project, "media/a.mp4"), None);
        assert_ne!(content(project, "media/a.mp4", &go).unwrap(), one);
        // The same content under another name is the same content.
        fs::write(project.join("media/b.mp4"), "one").unwrap();
        assert_eq!(content(project, "media/b.mp4", &go).unwrap(), one);
        assert!(names(project).iter().all(|name| name.ends_with(".content")));
    }

    #[test]
    fn a_file_that_is_changed_while_it_is_read_is_read_again() {
        let project = tempfile::tempdir().unwrap();
        let project = project.path();
        fs::create_dir(project.join("media")).unwrap();
        let file = project.join("media/a.mp4");
        fs::write(&file, "old").unwrap();
        let go = CancellationToken::new();
        let mut times = 0;
        let content = content_of_one_version(project, "media/a.mp4", |path| {
            let content = read_content(path, &go);
            times += 1;
            if times == 1 {
                fs::write(path, "new one").unwrap();
            }
            content
        });
        let new = Content(short(Sha256::new_with_prefix("new one")));
        assert_eq!((content.unwrap(), times), (new.clone(), 2));
        assert_eq!(known_content(project, "media/a.mp4"), Some(new));
        let always = content_of_one_version(project, "media/a.mp4", |path| {
            let content = read_content(path, &go);
            fs::write(path, fs::read_to_string(path).unwrap() + ".").unwrap();
            content
        });
        always.unwrap_err();
        assert_eq!(known_content(project, "media/a.mp4"), None);
    }

    #[test]
    fn what_a_crash_left_is_deleted_and_what_is_being_written_is_not() {
        let project = tempfile::tempdir().unwrap();
        let project = project.path();
        let mine = Temp::new(project).unwrap();
        fs::write(mine.path(), "half").unwrap();
        fs::write(folder_of(project).join("old.part"), "half").unwrap();
        fs::write(folder_of(project).join("whole.wav"), "whole").unwrap();
        clean_up(project);
        assert_eq!(names(project).len(), 2);
        assert!(mine.path().exists());
        drop(mine);
        assert_eq!(names(project), ["whole.wav"]);
    }

    #[tokio::test]
    async fn a_file_gets_its_name_only_when_it_is_whole_and_is_made_once() {
        let project = tempfile::tempdir().unwrap();
        let project = project.path();
        let to = folder_of(project).join("sound.wav");
        let go = CancellationToken::new();
        let tools = Tools {
            chrome: "".into(),
            ffmpeg: "".into(),
            ffprobe: "".into(),
        };
        let room = Room::new(project);
        let work = |cancel| Work {
            tools: &tools,
            project,
            room: &room,
            cancel,
        };
        let work_on = work(&go);
        let lane = Lane::small_things();
        let failed = make(&work_on, to.clone(), lane, 1, |part, _| async move {
            fs::write(part, "half").unwrap();
            Err(MediaError::DiskFull)
        });
        assert!(matches!(failed.await, Err(MediaError::DiskFull)));
        assert_eq!(names(project), [""; 0]);

        // The app closing while the last bytes were written.
        let stop = CancellationToken::new();
        let to_stop = work(&stop);
        let stopped = make(&to_stop, to.clone(), lane, 1, |part, _| {
            stop.cancel();
            async move {
                fs::write(part, "half").unwrap();
                Ok(())
            }
        });
        assert!(stopped.await.unwrap_err().is_cancelled());
        assert_eq!(names(project), [""; 0]);

        // The disk fills up while a program writes.
        pretend_free_space(project, Some(2 * SPARE));
        let filled = make(&work_on, to.clone(), lane, 1, |part, stop| async move {
            fs::write(part, "half").unwrap();
            pretend_free_space(project, Some(SPARE / 3));
            stop.cancelled().await;
            Err(MediaError::Cancelled)
        });
        // Without the watch on the disk it would never end.
        let filled = tokio::time::timeout(Duration::from_secs(60), filled).await;
        assert!(matches!(filled.unwrap(), Err(MediaError::DiskFull)));

        // Something that was stopped does not count, whatever it says of itself.
        pretend_free_space(project, Some(2 * SPARE));
        let half = make(&work_on, to.clone(), lane, 1, |part, stop| async move {
            fs::write(part, "half").unwrap();
            pretend_free_space(project, Some(SPARE / 3));
            stop.cancelled().await;
            Ok(())
        });
        let half = tokio::time::timeout(Duration::from_secs(60), half).await;
        assert!(matches!(half.unwrap(), Err(MediaError::DiskFull)));
        let refused = make(&work_on, to.clone(), lane, 1, |_, _| async { Ok(()) });
        assert!(matches!(refused.await, Err(MediaError::NoRoom { .. })));
        pretend_free_space(project, None);
        assert_eq!(names(project), [""; 0]);

        let made = AtomicU32::new(0);
        let once = |lane| {
            make(&work_on, to.clone(), lane, 1, |part, _| async {
                made.fetch_add(1, Ordering::SeqCst);
                tokio::task::yield_now().await;
                fs::write(part, "whole").unwrap();
                Ok(())
            })
        };
        let (a, b, c) = tokio::join!(once(lane), once(Lane::asked_for()), once(lane));
        assert_eq!(
            [a.unwrap(), b.unwrap(), c.unwrap()],
            [&to, &to, &to].map(Clone::clone)
        );
        assert_eq!(made.load(Ordering::SeqCst), 1);
        assert_eq!(names(project), ["sound.wav"]);
    }

    /// What Windows has for links that need no special rights.
    #[cfg(windows)]
    #[test]
    fn nothing_is_written_through_a_junction_that_leads_out_of_the_project() {
        for folder in [CACHE, ".motionwright/cache/media"] {
            let place = tempfile::tempdir().unwrap();
            let (project, outside) = (place.path().join("project"), place.path().join("outside"));
            let link = project.join(folder);
            fs::create_dir_all(link.parent().unwrap()).unwrap();
            fs::create_dir(&outside).unwrap();
            let path = |path: &Path| path.to_str().unwrap().replace('/', "\\");
            let mut command = std::process::Command::new("cmd");
            command.args(["/C", "mklink", "/J", &path(&link), &path(&outside)]);
            assert!(command.output().unwrap().status.success());
            assert!(Temp::new(&project).is_err());
            assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
        }
    }

    #[cfg(unix)]
    #[test]
    fn nothing_is_written_through_a_link_that_leads_out_of_the_project() {
        let place = tempfile::tempdir().unwrap();
        let (project, outside) = (place.path().join("project"), place.path().join("outside"));
        fs::create_dir_all(project.join(".motionwright")).unwrap();
        fs::create_dir(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, project.join(CACHE)).unwrap();
        assert!(Temp::new(&project).is_err());
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
    }
}

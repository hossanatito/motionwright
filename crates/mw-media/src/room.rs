//! Room on the disk for everything that is being made and still will be.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};

use crate::MediaError;
use crate::cache::lock;
use crate::disk::free_space;

/// Stays free beside what is made, so that the project can always be saved.
pub(crate) const SPARE: u64 = 100 * 1024 * 1024;

/// What one piece of work still has to write. As long as it is there, nobody else gets that room.
pub(crate) struct Room {
    project: PathBuf,
    number: u64,
}

#[derive(Default)]
struct Claim {
    project: PathBuf,
    /// What is not written yet, and what the file below is going to have.
    bytes: u64,
    /// The file that is being written. What it has already is not free any more, so it is not
    /// counted again.
    writing: Option<(PathBuf, u64)>,
}

impl Claim {
    fn left(&self) -> u64 {
        let written = self.writing.as_ref().map_or(0, |(file, expected)| {
            std::fs::metadata(file).map_or(0, |found| found.len().min(*expected))
        });
        self.bytes.saturating_sub(written)
    }
}

type Claims = HashMap<u64, Claim>;
static CLAIMS: LazyLock<Mutex<Claims>> = LazyLock::new(Mutex::default);

/// How much is free for new work. If the system does not tell, the writing finds out.
fn free_for(claims: &Claims, project: &Path, but: Option<u64>) -> u64 {
    let others = claims
        .iter()
        .filter(|(number, claim)| Some(**number) != but && claim.project == project);
    let claimed: u64 = others.map(|(_, claim)| claim.left()).sum();
    free_space(project)
        .unwrap_or(u64::MAX)
        .saturating_sub(claimed)
}

impl Room {
    /// Work that has not asked for room yet.
    pub(crate) fn new(project: &Path) -> Room {
        Self::put(&mut lock(&CLAIMS), project, 0)
    }

    fn put(claims: &mut Claims, project: &Path, bytes: u64) -> Room {
        static NUMBER: AtomicU64 = AtomicU64::new(0);
        let number = NUMBER.fetch_add(1, Ordering::Relaxed);
        let project = project.to_owned();
        let claim = Claim {
            project: project.clone(),
            bytes,
            writing: None,
        };
        claims.insert(number, claim);
        Room { project, number }
    }

    /// Room for several files together, or for none of them.
    pub(crate) fn for_all(project: &Path, needs: &[u64]) -> Result<Vec<Room>, MediaError> {
        let mut claims = lock(&CLAIMS);
        let needed = needs.iter().sum::<u64>() + SPARE;
        let free = free_for(&claims, project, None);
        if free < needed {
            let files = needs.len();
            return Err(MediaError::NoRoom {
                files,
                needed,
                free,
            });
        }
        let rooms = needs
            .iter()
            .map(|need| Self::put(&mut claims, project, *need));
        Ok(rooms.collect())
    }

    /// Makes sure that there is room for a file that is written now.
    pub(crate) fn write(&self, file: &Path, bytes: u64) -> Result<(), MediaError> {
        let mut claims = lock(&CLAIMS);
        let has = claims.get(&self.number).map_or(0, |claim| claim.bytes);
        if has < bytes {
            let needed = bytes + SPARE;
            let free = free_for(&claims, &self.project, Some(self.number));
            if free < needed {
                return Err(MediaError::NoRoom {
                    files: 1,
                    needed,
                    free,
                });
            }
        }
        if let Some(claim) = claims.get_mut(&self.number) {
            claim.bytes = has.max(bytes);
            claim.writing = Some((file.to_owned(), bytes));
        }
        Ok(())
    }

    /// So much of what was expected is written, or is not needed after all.
    pub(crate) fn written(&self, bytes: u64) {
        if let Some(claim) = lock(&CLAIMS).get_mut(&self.number) {
            claim.bytes = claim.bytes.saturating_sub(bytes);
            claim.writing = None;
        }
    }

    /// Whether so little is left that the work has to stop. Files can become larger than
    /// expected, and other programs write too.
    pub(crate) fn is_used_up(&self) -> bool {
        free_space(&self.project).is_ok_and(|free| free < SPARE / 2)
    }

    /// Whether there is as much again as an attempt needed that failed.
    pub(crate) fn is_there(project: &Path, needed: u64) -> bool {
        free_for(&lock(&CLAIMS), project, None) >= needed
    }
}

impl Drop for Room {
    fn drop(&mut self) {
        lock(&CLAIMS).remove(&self.number);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pretend_free_space;

    const MB: u64 = 1024 * 1024;

    #[test]
    fn what_is_claimed_is_not_given_again() {
        let project = tempfile::tempdir().unwrap();
        let project = project.path();
        pretend_free_space(project, Some(200 * MB));
        let refused = Room::for_all(project, &[50 * MB, 51 * MB]).err().unwrap();
        let expected = "There is not enough room on the disk. These 2 files need 201 MB, and \
                        200 MB is free.";
        assert_eq!(refused.to_string(), expected);
        let rooms = Room::for_all(project, &[50 * MB, 30 * MB]).unwrap();
        let other = Room::new(project);
        let file = project.join("file");
        other.write(&file, 21 * MB).unwrap_err();
        other.write(&file, 20 * MB).unwrap();
        // It has room already, whatever the others have.
        rooms[0].write(&file, 50 * MB).unwrap();

        // What is written is not free any more. Both are not counted.
        std::fs::File::create(&file)
            .unwrap()
            .set_len(10 * MB)
            .unwrap();
        pretend_free_space(project, Some(190 * MB));
        let last = Room::for_all(project, &[10 * MB]).unwrap();
        Room::for_all(project, &[MB]).err().unwrap();
        drop(last);
        rooms[0].written(50 * MB);
        pretend_free_space(project, Some(150 * MB));
        Room::for_all(project, &[MB]).unwrap();
        // When all is over, all of it is there again but for the spare part.
        drop((rooms, other));
        Room::for_all(project, &[50 * MB]).unwrap();
        Room::for_all(project, &[51 * MB]).err().unwrap();
        // Other projects are not concerned.
        assert!(!Room::is_there(project, 151 * MB));
        pretend_free_space(project, None);
    }
}

//! The app's log, for finding out what went wrong on somebody's computer.
//!
//! Write to it with `log::error!`, `log::warn!` and `log::info!`. It must hold nothing of a
//! user's project but the names of files: no headline, no setting, no text from a graphic, and
//! not what FFmpeg says of a file, which can be its title.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::panic::{self, Location};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use log::{LevelFilter, Log, Metadata, Record};
use mw_runtime::HELPER_OUTPUT;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

/// How large a file may grow. There are two at most: this one, and the one before it.
const LIMIT: u64 = 5_000_000;
/// How much of one message is kept, in bytes.
const MESSAGE_LIMIT: usize = 8 * 1024;
/// Whose messages are kept. The libraries log a lot, and not with our rules in mind.
const OURS: [&str; 3] = ["mw_", "motionwright", "helper"];

/// Starts to log to standard error and to `MotionWright.log` in this folder.
pub fn start(folder: &Path) {
    let log = AppLog(LogFile::new(folder, LIMIT));
    if log::set_boxed_logger(Box::new(log)).is_err() {
        return;
    }
    log::set_max_level(LevelFilter::Info);

    // What a panic says can hold any text, so only its place goes to the file. Standard error
    // still gets the rest.
    let report = panic::take_hook();
    panic::set_hook(Box::new(move |fault| {
        let place = fault.location().map(Location::to_string);
        log::error!("A fault in the app at {}", place.unwrap_or_default());
        report(fault);
    }));
}

struct AppLog(LogFile);

impl Log for AppLog {
    fn enabled(&self, metadata: &Metadata) -> bool {
        metadata.target() == HELPER_OUTPUT || is_for_the_file(metadata)
    }

    fn log(&self, record: &Record) {
        if self.enabled(record.metadata()) {
            let line = line_of(record);
            // An installed app has no standard error, which must not stop it.
            let _ = io::stderr().write_all(line.as_bytes());
            if is_for_the_file(record.metadata()) {
                self.0.write(&line);
            }
        }
    }

    fn flush(&self) {}
}

fn is_for_the_file(metadata: &Metadata) -> bool {
    OURS.iter().any(|ours| metadata.target().starts_with(ours))
}

fn line_of(record: &Record) -> String {
    let mut message = record.args().to_string();
    if message.len() > MESSAGE_LIMIT {
        message.truncate(message.floor_char_boundary(MESSAGE_LIMIT));
        message.push('…');
    }
    // A line that does not begin with the time belongs to the one before it.
    let message = message.replace('\n', "\n    ");
    let now = OffsetDateTime::now_utc().replace_nanosecond(0);
    let now = now.ok().and_then(|now| now.format(&Rfc3339).ok());
    let (now, level) = (now.unwrap_or_default(), record.level());
    format!("{now} {level} {}: {message}\n", record.target())
}

struct LogFile {
    path: PathBuf,
    /// Where the file goes when it is full.
    older: PathBuf,
    limit: u64,
    /// The open file and how large it is. There is none if it cannot be written.
    open: Mutex<Option<(File, u64)>>,
}

impl LogFile {
    fn new(folder: &Path, limit: u64) -> LogFile {
        let path = folder.join("MotionWright.log");
        let open = append_to(&path);
        if let Err(error) = &open {
            eprintln!("There is no log file: {error}");
        }
        LogFile {
            older: folder.join("MotionWright.old.log"),
            path,
            limit,
            open: Mutex::new(open.ok()),
        }
    }

    fn write(&self, line: &str) {
        // Nothing is left half-changed if a thread panics.
        let mut open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        let length = line.len() as u64;
        if open.is_none() {
            // What was in the way may have gone.
            *open = append_to(&self.path).ok();
        }
        if open
            .as_ref()
            .is_some_and(|(_, size)| *size > 0 && size + length > self.limit)
        {
            // Windows does not rename a file that is open.
            *open = None;
            // If it cannot be moved, for example because it is being read, it starts again.
            let moved = fs::rename(&self.path, &self.older);
            let fresh = moved.and_then(|()| append_to(&self.path));
            *open = fresh
                .or_else(|_| File::create(&self.path).map(|file| (file, 0)))
                .ok();
        }
        if let Some((file, size)) = open.as_mut()
            && file.write_all(line.as_bytes()).is_ok()
        {
            *size += length;
        }
    }
}

fn append_to(path: &Path) -> io::Result<(File, u64)> {
    if let Some(folder) = path.parent() {
        fs::create_dir_all(folder)?;
    }
    let file = OpenOptions::new().create(true).append(true).open(path)?;
    let size = file.metadata()?.len();
    Ok((file, size))
}

#[cfg(test)]
mod tests {
    use log::Level;

    use super::*;

    fn line(message: &str) -> String {
        line_of(
            &Record::builder()
                .level(Level::Warn)
                .target("helper")
                .args(format_args!("{message}"))
                .build(),
        )
    }

    fn read(folder: &Path, name: &str) -> String {
        fs::read_to_string(folder.join(name)).unwrap()
    }

    #[test]
    fn a_line_says_when_and_who() {
        let text = line("two\nlines");
        let (time, rest) = text.split_once(' ').unwrap();
        assert!(OffsetDateTime::parse(time, &Rfc3339).is_ok(), "{time}");
        assert_eq!(rest, "WARN helper: two\n    lines\n");
    }

    #[test]
    fn only_our_own_messages_reach_the_file() {
        let folder = tempfile::tempdir().unwrap();
        let log = AppLog(LogFile::new(folder.path(), 1000));
        for target in [
            "helper",
            "hyper_util::client",
            HELPER_OUTPUT,
            "mw_runtime::download",
            "reqwest::connect",
            "motionwright_desktop",
        ] {
            let message = format_args!("this is from {target}");
            let mut record = Record::builder();
            log.log(
                &record
                    .level(Level::Info)
                    .target(target)
                    .args(message)
                    .build(),
            );
        }
        let text = read(folder.path(), "MotionWright.log");
        let who = text.lines().map(|line| line.rsplit(' ').next().unwrap());
        assert_eq!(
            Vec::from_iter(who),
            ["helper", "mw_runtime::download", "motionwright_desktop"]
        );
    }

    #[test]
    fn what_the_helper_printed_is_still_on_the_screen() {
        let folder = tempfile::tempdir().unwrap();
        let log = AppLog(LogFile::new(folder.path(), 1000));
        let shown = |target| log.enabled(&Metadata::builder().target(target).build());
        assert!(shown(HELPER_OUTPUT) && shown("helper"));
        assert!(!shown("hyper_util::client"));
    }

    #[test]
    fn goes_on_where_the_last_start_of_the_app_ended() {
        let folder = tempfile::tempdir().unwrap();
        // In a folder that is not there yet, whose name is not plain.
        let folder = folder.path().join("Zoë Smith").join("logs");
        LogFile::new(&folder, 1000).write(&line("yesterday"));
        LogFile::new(&folder, 1000).write(&line("today"));
        let text = read(&folder, "MotionWright.log");
        assert!(text.contains("yesterday") && text.contains("today"));
    }

    #[test]
    fn keeps_two_files_that_stay_within_the_limit() {
        let folder = tempfile::tempdir().unwrap();
        let log = LogFile::new(folder.path(), 1000);
        for n in 0..200 {
            log.write(&line(&format!("message {n}")));
        }
        let names = fs::read_dir(folder.path()).unwrap().count();
        assert_eq!(names, 2);
        let newer = read(folder.path(), "MotionWright.log");
        let older = read(folder.path(), "MotionWright.old.log");
        assert!(newer.len() <= 1000 && older.len() <= 1000);
        assert!(newer.ends_with("message 199\n"));
        // Nothing is lost between the two.
        let last_of_older = older.trim_end().rsplit(' ').next().unwrap();
        let next: u32 = last_of_older.parse::<u32>().unwrap() + 1;
        let first = newer.lines().next().unwrap();
        assert!(first.ends_with(&format!("message {next}")), "{first}");
    }

    #[test]
    fn cuts_a_message_that_is_too_long() {
        let text = line(&"é".repeat(100_000));
        assert!(text.len() < MESSAGE_LIMIT + 100, "{}", text.len());
        assert!(text.ends_with("é…\n"));
    }

    #[test]
    fn tries_again_after_the_file_could_not_be_opened() {
        let folder = tempfile::tempdir().unwrap();
        // Folders of these names keep files from getting them.
        let names =
            ["MotionWright.log", "MotionWright.old.log"].map(|name| folder.path().join(name));
        let block = || {
            for name in &names {
                fs::create_dir_all(name.join("inside")).unwrap();
            }
        };
        let unblock = || {
            for name in &names {
                fs::remove_dir_all(name).unwrap();
            }
        };
        block();
        let log = LogFile::new(folder.path(), 100);
        log.write(&line("lost"));
        unblock();
        log.write(&line("back at the first start"));
        assert!(read(folder.path(), "MotionWright.log").contains("back at the first start"));

        // The same when it goes wrong because the file is full.
        *log.open.lock().unwrap() = None;
        fs::remove_file(&names[0]).unwrap();
        block();
        log.write(&line("lost"));
        unblock();
        fs::write(&names[0], [b'x'; 100]).unwrap();
        log.write(&line("back after it was full"));
        assert!(read(folder.path(), "MotionWright.old.log").starts_with("xxx"));
        let text = read(folder.path(), "MotionWright.log");
        assert!(text.contains("back after it was full") && !text.contains('x'));
    }

    #[test]
    fn a_folder_that_cannot_be_written_is_no_trouble() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("a file");
        fs::write(&file, "").unwrap();
        LogFile::new(&file, 1000).write(&line("nobody hears this"));
    }
}

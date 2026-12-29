//! Fetching a file from the internet, checking that it is the right one, and unpacking it.

use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::Duration;

use reqwest::header::{CONTENT_RANGE, CONTENT_TYPE, RANGE};
use reqwest::{Client, Response, StatusCode};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio::task::spawn_blocking;
use tokio::time::sleep;
use zip::ZipArchive;

use crate::files;

/// How a ZIP file begins.
const ZIP_START: &[u8] = b"PK\x03\x04";

/// One exact file: a ZIP with a program in it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Download {
    /// The program's name, for the user.
    pub name: String,
    pub version: String,
    pub url: String,
    pub bytes: u64,
    /// In small letters.
    pub sha256: String,
    /// Files in the ZIP that nothing here needs.
    #[serde(default, rename = "leaveOut")]
    pub leave_out: Vec<String>,
}

/// Why a program could not be fetched. The messages are shown to users, and `detail` is for the
/// log. Trying again is worth it after each of them.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DownloadError {
    /// What has arrived is kept, and the next try carries on from there.
    #[error("{name} could not be downloaded. Check your internet connection and try again.")]
    NoConnection { name: String, detail: String },
    #[error("{name} could not be downloaded, because its server refused. Please try again later.")]
    Refused { name: String, status: u16 },
    #[error(
        "Something else arrived in place of {name}. Some networks, such as those in hotels, do \
         this until you sign in. Open a web page in your browser, sign in if it asks you to, and \
         try again."
    )]
    NotTheFile { name: String, detail: String },
    #[error("The download of {name} was damaged, so it was deleted. Please try again.")]
    WrongChecksum { name: String, found: String },
    #[error("There is not enough space on the disk for {name}. Free some space and try again.")]
    DiskFull { name: String },
    #[error("{name} could not be saved on this computer. Please try again.")]
    CannotSave { name: String, detail: String },
    #[error("{name} could not be unpacked. Please try again.")]
    CannotUnpack { name: String, detail: String },
}

impl DownloadError {
    pub(crate) fn saving(download: &Download, error: &io::Error) -> DownloadError {
        let name = download.name.clone();
        match error.kind() {
            ErrorKind::StorageFull | ErrorKind::QuotaExceeded => DownloadError::DiskFull { name },
            _ => DownloadError::CannotSave {
                name,
                detail: error.to_string(),
            },
        }
    }

    /// Whether it may work a moment later without the user doing anything.
    fn may_pass(&self) -> bool {
        match self {
            DownloadError::NoConnection { .. } => true,
            DownloadError::Refused { status, .. } => *status >= 500 || *status == 429,
            _ => false,
        }
    }
}

/// How patiently a file is fetched.
#[derive(Debug, Clone)]
pub struct Downloader {
    /// How often to try when the connection breaks, before the user is told.
    pub tries: u32,
    /// How long to wait after the first failed try. It grows with each.
    pub pause: Duration,
    /// How long nothing may arrive before the connection counts as broken.
    pub stall: Duration,
}

impl Default for Downloader {
    fn default() -> Downloader {
        Downloader {
            tries: 5,
            pause: Duration::from_secs(1),
            stall: Duration::from_secs(30),
        }
    }
}

impl Downloader {
    /// Fetches a file into `part`, carrying on from what is there already. `have` is told how
    /// many bytes are there. It does not check them: that is for `check`.
    ///
    /// It goes through the proxy that the system is set to use. Dropping the future stops it, and
    /// what has arrived stays for the next time.
    pub async fn fetch(
        &self,
        download: &Download,
        part: &Path,
        mut have: impl FnMut(u64),
    ) -> Result<(), DownloadError> {
        let client = Client::builder()
            // A secure address must not lead to one that is not.
            .https_only(download.url.starts_with("https:"))
            .connect_timeout(self.stall)
            .read_timeout(self.stall)
            .build()
            .map_err(|error| no_connection(download, &error))?;
        let mut tried = 1;
        loop {
            match fetch_rest(&client, download, part, &mut have).await {
                Err(error) if error.may_pass() && tried < self.tries => {
                    log::warn!("A download broke off, and is tried again: {error:?}");
                    sleep(self.pause * tried).await;
                    tried += 1;
                }
                done => return done,
            }
        }
    }
}

/// How much of a download has arrived.
pub(crate) fn arrived(download: &Download, part: &Path) -> u64 {
    let there = fs::metadata(part).map_or(0, |found| found.len());
    // More than the whole is not a part of it.
    if there > download.bytes { 0 } else { there }
}

async fn fetch_rest(
    client: &Client,
    download: &Download,
    part: &Path,
    have: &mut impl FnMut(u64),
) -> Result<(), DownloadError> {
    let mut there = arrived(download, part);
    have(there);
    if there == download.bytes {
        return Ok(());
    }
    let mut request = client.get(&download.url);
    if there > 0 {
        request = request.header(RANGE, format!("bytes={there}-"));
    }
    let mut response = request
        .send()
        .await
        .map_err(|error| no_connection(download, &error))?;

    // Until the answer has proved to be the file, what is there already is left alone.
    refuse_web_page(download, &response)?;
    let saving = |error: io::Error| DownloadError::saving(download, &error);
    let mut first = Vec::new();
    match response.status() {
        StatusCode::PARTIAL_CONTENT if continues(&response, there) => {}
        StatusCode::OK => {
            // The server sends the whole file, whatever it was asked for.
            there = 0;
            if let Some(length) = response.content_length()
                && length != download.bytes
            {
                let detail = format!("It is {length} bytes long.");
                return Err(not_the_file(download, detail));
            }
            while first.len() < ZIP_START.len()
                && let Some(more) = next(download, &mut response).await?
            {
                first.extend_from_slice(&more);
            }
            if !first.starts_with(ZIP_START) {
                return Err(not_the_file(download, "It is not a ZIP file.".into()));
            }
        }
        StatusCode::PARTIAL_CONTENT | StatusCode::RANGE_NOT_SATISFIABLE => {
            // The server cannot carry on from here, so the next try starts again.
            remove(part).await.map_err(saving)?;
            let detail = "The server did not carry on where it was asked to.".into();
            let name = download.name.clone();
            return Err(DownloadError::NoConnection { name, detail });
        }
        status => {
            return Err(DownloadError::Refused {
                name: download.name.clone(),
                status: status.as_u16(),
            });
        }
    }

    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(there == 0)
        .append(there > 0)
        .open(part)
        .await
        .map_err(saving)?;
    let mut chunk = first;
    let broken = loop {
        there += chunk.len() as u64;
        if there > download.bytes {
            drop(file);
            remove(part).await.map_err(saving)?;
            return Err(not_the_file(download, "It is too long.".into()));
        }
        file.write_all(&chunk).await.map_err(saving)?;
        have(there);
        match next(download, &mut response).await {
            Ok(Some(more)) => chunk = more,
            Ok(None) => break None,
            Err(error) => break Some(error),
        }
    };
    // Without this, a failed write would go unnoticed.
    file.flush().await.map_err(saving)?;
    match broken {
        Some(error) => Err(error),
        None if there < download.bytes => Err(DownloadError::NoConnection {
            name: download.name.clone(),
            detail: format!("The connection ended after {there} bytes."),
        }),
        None => Ok(()),
    }
}

async fn remove(part: &Path) -> io::Result<()> {
    let part = part.to_owned();
    spawn_blocking(move || files::remove_file(&part)).await?
}

async fn next(
    download: &Download,
    response: &mut Response,
) -> Result<Option<Vec<u8>>, DownloadError> {
    match response.chunk().await {
        Ok(chunk) => Ok(chunk.map(|bytes| bytes.to_vec())),
        Err(error) => Err(no_connection(download, &error)),
    }
}

fn no_connection(download: &Download, error: &reqwest::Error) -> DownloadError {
    DownloadError::NoConnection {
        name: download.name.clone(),
        // The message alone does not say what lies behind it.
        detail: format!("{error:?}"),
    }
}

fn not_the_file(download: &Download, detail: String) -> DownloadError {
    let name = download.name.clone();
    DownloadError::NotTheFile { name, detail }
}

/// A network that wants the user to sign in answers with a page of its own.
fn refuse_web_page(download: &Download, response: &Response) -> Result<(), DownloadError> {
    let status = response.status();
    let kind = response.headers().get(CONTENT_TYPE);
    let is_page = kind.is_some_and(|kind| kind.as_bytes().starts_with(b"text/html"));
    if (status.is_success() && is_page) || status == StatusCode::NETWORK_AUTHENTICATION_REQUIRED {
        let detail = format!("A web page came, with status {status}.");
        return Err(not_the_file(download, detail));
    }
    Ok(())
}

/// Whether a partial answer begins at `start`.
fn continues(response: &Response, start: u64) -> bool {
    let range = response.headers().get(CONTENT_RANGE);
    range
        .and_then(|range| range.to_str().ok()?.strip_prefix("bytes ")?.split_once('-'))
        .is_some_and(|(from, _)| from.parse() == Ok(start))
}

/// Checks a fetched file and unpacks it as `folder`, in which each of `programs` must then be.
/// The folder gets its name last, so it is there only when it is whole. The file is deleted once
/// it is unpacked, or if it turns out to be a wrong one.
pub(crate) async fn unpack(
    download: &Download,
    part: &Path,
    folder: &Path,
    programs: &[&str],
) -> Result<(), DownloadError> {
    let (download, part, folder) = (download.clone(), part.to_owned(), folder.to_owned());
    let programs = Vec::from_iter(programs.iter().map(|program| program.to_string()));
    let name = download.name.clone();
    let work = move || unpack_now(&download, &part, &folder, &programs);
    spawn_blocking(work).await.unwrap_or_else(|error| {
        let detail = error.to_string();
        Err(DownloadError::CannotUnpack { name, detail })
    })
}

fn unpack_now(
    download: &Download,
    part: &Path,
    folder: &Path,
    programs: &[String],
) -> Result<(), DownloadError> {
    let saving = |error: io::Error| DownloadError::saving(download, &error);
    let found = sha256_of(part).map_err(saving)?;
    if found != download.sha256 {
        files::remove_file(part).map_err(saving)?;
        let name = download.name.clone();
        return Err(DownloadError::WrongChecksum { name, found });
    }

    let unpacking = folder.with_added_extension("unpacking");
    let unpacked = extract(download, part, &unpacking, programs)
        .and_then(|()| files::remove_folder(folder).map_err(saving))
        .and_then(|()| files::rename(&unpacking, folder).map_err(saving));
    if let Err(error) = unpacked {
        // The first error says more than one from cleaning up.
        let _ = files::remove_folder(&unpacking);
        // The right file, but it cannot be used. Another try would only find the same.
        if matches!(error, DownloadError::CannotUnpack { .. }) {
            let _ = files::remove_file(part);
        }
        return Err(error);
    }
    if let Err(error) = files::remove_file(part) {
        // The program is in place. This is tried again after the next download.
        log::warn!("{} could not be deleted: {error}", part.display());
    }
    Ok(())
}

fn sha256_of(path: &Path) -> io::Result<String> {
    let mut hash = Sha256::new();
    let mut file = fs::File::open(path)?;
    let mut buffer = vec![0; 1 << 20];
    loop {
        let read = io::Read::read(&mut file, &mut buffer)?;
        if read == 0 {
            break;
        }
        hash.update(&buffer[..read]);
    }
    let hash = hash.finalize();
    Ok(hash.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn extract(
    download: &Download,
    part: &Path,
    folder: &Path,
    programs: &[String],
) -> Result<(), DownloadError> {
    let saving = |error: io::Error| DownloadError::saving(download, &error);
    let refused = |detail: String| DownloadError::CannotUnpack {
        name: download.name.clone(),
        detail,
    };

    files::remove_folder(folder).map_err(saving)?;
    fs::create_dir_all(folder).map_err(saving)?;
    let file = fs::File::open(part).map_err(saving)?;
    let mut zip = ZipArchive::new(file).map_err(|error| refused(error.to_string()))?;
    for index in 0..zip.len() {
        let mut entry = zip
            .by_index(index)
            .map_err(|error| refused(error.to_string()))?;
        let name = entry
            .name()
            .map_err(|error| refused(error.to_string()))?
            .into_owned();
        // A link could lead out of the folder too.
        let Some(path) = path_inside(&name).filter(|_| !entry.is_symlink()) else {
            return Err(refused(format!("It holds a wrong path: {name}")));
        };
        if download.leave_out.contains(&name) {
            continue;
        }
        let path = folder.join(path);
        if entry.is_dir() {
            fs::create_dir_all(path).map_err(saving)?;
            continue;
        }
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(saving)?;
        }
        let mut file = fs::File::create(path).map_err(saving)?;
        io::copy(&mut entry, &mut file).map_err(saving)?;
        // Otherwise a power cut could leave empty files in a folder that looks whole.
        file.sync_all().map_err(saving)?;
    }
    match programs
        .iter()
        .find(|program| !folder.join(program).is_file())
    {
        Some(missing) => Err(refused(format!("It does not hold {missing}."))),
        None => Ok(()),
    }
}

/// The path of a file in a ZIP, or nothing if it could lead out of the folder it is unpacked in.
/// The rules are those of Windows on every system.
fn path_inside(name: &str) -> Option<PathBuf> {
    let name = name.strip_suffix(['/', '\\']).unwrap_or(name);
    name.split(['/', '\\'])
        // A colon names a drive.
        .map(|part| (!matches!(part, "" | "." | "..") && !part.contains(':')).then_some(part))
        .collect()
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::*;

    fn download(file: &[u8]) -> Download {
        let hash = Sha256::digest(file);
        Download {
            name: "Chrome".into(),
            version: "1".into(),
            url: String::new(),
            bytes: file.len() as u64,
            sha256: hash.iter().map(|byte| format!("{byte:02x}")).collect(),
            leave_out: Vec::new(),
        }
    }

    /// The program is there and right, so the user has no use for hearing of this.
    #[test]
    fn a_zip_that_cannot_be_deleted_is_no_failure() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("chrome-1");
        fs::create_dir(&folder).unwrap();
        let mut zip = zip::ZipWriter::new(io::Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        zip.start_file("chrome.exe", options).unwrap();
        zip.write_all(b"program").unwrap();
        let file = zip.finish().unwrap().into_inner();
        // It lies in the folder that is replaced, so it is gone when it is to be deleted.
        let part = folder.join("file.part");
        fs::write(&part, &file).unwrap();
        unpack_now(&download(&file), &part, &folder, &["chrome.exe".into()]).unwrap();
        assert_eq!(fs::read(folder.join("chrome.exe")).unwrap(), b"program");
    }

    #[test]
    fn only_paths_inside_the_folder_are_unpacked() {
        for good in ["a.exe", "a/Zoë b/c.pak", "a/b/", r"a\b"] {
            assert!(path_inside(good).is_some(), "{good}");
        }
        for bad in [
            "",
            "/",
            "/a",
            "../a",
            "a/../../b",
            "a/..",
            "./a",
            "a//b",
            r"..\a",
            r"\a",
            r"\\server\share\a",
            "C:/a",
            "C:a",
        ] {
            assert_eq!(path_inside(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_full_disk_is_told_from_other_trouble() {
        let download = download(b"");
        let told = |code| DownloadError::saving(&download, &io::Error::from_raw_os_error(code));
        let (full, denied): (&[i32], i32) = if cfg!(windows) {
            // ERROR_HANDLE_DISK_FULL and ERROR_DISK_FULL, then ERROR_ACCESS_DENIED.
            (&[39, 112], 5)
        } else {
            // ENOSPC, then EACCES.
            (&[28], 13)
        };
        for code in full {
            assert!(matches!(told(*code), DownloadError::DiskFull { .. }));
        }
        assert!(matches!(told(denied), DownloadError::CannotSave { .. }));
    }
}

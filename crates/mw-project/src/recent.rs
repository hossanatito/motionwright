//! The projects that were opened before.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::disk::{RealDisk, patiently, replace_file};
use crate::recovery::may_hold_project;

/// How many are remembered.
const MOST: usize = 30;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentProject {
    pub name: String,
    pub folder: PathBuf,
    /// When it was last opened, in milliseconds since 1970.
    pub opened_at: u64,
}

impl RecentProject {
    /// Whether the project is no longer in its folder.
    pub fn is_missing(&self) -> bool {
        !may_hold_project(&self.folder)
    }
}

/// The list, in a file of its own outside the projects. It is only a convenience, so a file
/// that cannot be read counts as an empty list.
pub struct RecentProjects {
    file: PathBuf,
}

impl RecentProjects {
    pub fn new(file: PathBuf) -> Self {
        Self { file }
    }

    /// The latest first.
    pub fn list(&self) -> Vec<RecentProject> {
        let text = patiently(|| fs::read(&self.file)).unwrap_or_default();
        serde_json::from_slice(&text).unwrap_or_default()
    }

    /// Puts a project at the top, once.
    pub fn opened(&self, project: RecentProject) -> std::io::Result<()> {
        let mut list = self.list();
        list.retain(|other| !is_same(&other.folder, &project.folder));
        list.insert(0, project);
        list.truncate(MOST);
        self.write(&list)
    }

    /// Gives a project in the list its present name.
    pub fn renamed(&self, folder: &Path, name: &str) -> std::io::Result<()> {
        let mut list = self.list();
        let mut projects = list.iter_mut();
        match projects.find(|project| is_same(&project.folder, folder)) {
            Some(project) if project.name != name => project.name = name.to_owned(),
            _ => return Ok(()),
        }
        self.write(&list)
    }

    fn write(&self, list: &[RecentProject]) -> std::io::Result<()> {
        if let Some(folder) = self.file.parent() {
            fs::create_dir_all(folder)?;
        }
        replace_file(&RealDisk, &self.file, &serde_json::to_string_pretty(list)?)
    }
}

/// Windows and macOS do not tell large letters from small ones in paths.
fn is_same(a: &Path, b: &Path) -> bool {
    if cfg!(any(windows, target_os = "macos")) {
        a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
    } else {
        a == b
    }
}

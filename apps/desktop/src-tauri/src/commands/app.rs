//! How the app and its helper are doing.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use mw_runtime::plain_path;
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Manager};
use tauri_specta::Event;

use super::project::in_background;
use crate::helper_host::HelperHost;
use crate::show_in_folder::show_in_folder;

/// How the Node helper is doing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum HelperStatus {
    Starting,
    Ready {
        helper_version: String,
        node_version: String,
    },
    /// `reason` is written for the user.
    Failed {
        reason: String,
    },
}

#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AppStatus {
    pub app_version: String,
    pub helper: HelperStatus,
}

/// Sent to the window each time the helper's status changes.
#[derive(Debug, Clone, Serialize, Deserialize, Type, Event)]
pub struct HelperStatusChanged(pub HelperStatus);

/// How the app is doing now.
#[tauri::command]
pub async fn app_status(app: AppHandle) -> AppStatus {
    AppStatus {
        app_version: app.package_info().version.to_string(),
        helper: app.state::<Arc<HelperHost>>().status(),
    }
}

/// Starts the helper again after it has failed.
#[tauri::command]
pub async fn retry_helper(app: AppHandle) -> AppStatus {
    app.state::<Arc<HelperHost>>().retry();
    app_status(app).await
}

/// Shows the list of what MotionWright comes with, and their licences, in its folder. The window
/// says nothing about where: the file is the one that the installer put there.
#[tauri::command]
pub async fn show_licences(app: AppHandle) -> Result<(), String> {
    // Explorer cannot read the long form of a Windows path, which this folder can be given in.
    let folder = app.path().resource_dir().map(|folder| plain_path(&folder));
    let runtime = folder.map_err(|error| {
        log::error!("The app's own folder is not known: {error}");
        "The list of licences could not be shown.".to_owned()
    })?;
    in_background(move || show_in_folder(&notices_in(&runtime.join("runtime"))?)).await
}

/// The list in the folder that `prepare-runtime.mjs` and the build fill.
fn notices_in(runtime: &Path) -> Result<PathBuf, String> {
    let file = runtime.join("THIRD-PARTY-NOTICES.txt");
    if !file.is_file() {
        return Err(
            "This build of MotionWright has no list of licences. The installer puts it there."
                .into(),
        );
    }
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_list_of_licences_is_found_or_said_to_be_missing() {
        let runtime = tempfile::tempdir().unwrap();
        assert_eq!(
            notices_in(runtime.path()).unwrap_err(),
            "This build of MotionWright has no list of licences. The installer puts it there."
        );
        let file = runtime.path().join("THIRD-PARTY-NOTICES.txt");
        std::fs::write(&file, "the list").unwrap();
        assert_eq!(notices_in(runtime.path()).unwrap(), file);
    }
}

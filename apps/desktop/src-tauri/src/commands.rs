//! What the window can ask the app to do, and what the app tells the window.
//!
//! To add a command: write it here, add it to `api` in `lib.rs`, name it in `build.rs`, allow
//! it in `capabilities/default.json`, then write the TypeScript side again with
//! `cargo test -p motionwright-desktop -- --ignored write_bindings`.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Manager};
use tauri_specta::Event;

use crate::helper_host::HelperHost;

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

//! Creating, opening and closing a project, and hearing how it changes.

#![expect(unused_variables, reason = "these commands are stand-ins")]

use mw_project::{Graphic, Problem, Project};
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Manager, Wry};
use tauri_specta::Event;

use super::not_built;

/// The shape of a new project's picture.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum Shape {
    /// 1920×1080, with the size id `16x9`.
    Wide,
    /// 1080×1920, with the size id `9x16`.
    Tall,
    /// 1080×1080, with the size id `1x1`.
    Square,
}

/// The open project, as the window shows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ProjectState {
    /// Goes up with every change and every opening, for as long as the app runs, so of two
    /// states the one with the higher revision is the newer.
    // Specta refuses `u64`, because JavaScript is exact only up to 2^53. That is far enough.
    #[specta(type = u32)]
    pub revision: u64,
    /// The full path of the project's folder.
    pub folder: String,
    pub project: Project,
    /// Every graphic in the project's folder that could be read, used by a clip or not.
    pub graphics: Vec<Graphic>,
    /// What the project rules find now.
    pub problems: Vec<Problem>,
    /// The label of the step that undo would take back, if there is one.
    pub undo: Option<String>,
    /// The label of the step that redo would do again, if there is one.
    pub redo: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RecentProject {
    pub name: String,
    /// What `open_project` takes.
    pub folder: String,
    /// When it was last opened, in milliseconds since 1970, as JavaScript's `Date` counts.
    #[specta(type = u32)]
    pub opened_at: u64,
    /// The folder is no longer there.
    pub missing: bool,
}

/// Whether the project on disk is up to date.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SaveStatus {
    Saved,
    Saving,
    /// `reason` is written for the user. The app goes on trying.
    Failed {
        reason: String,
    },
}

/// Sent after every change to the open project, also one that a command has just answered with.
#[derive(Debug, Clone, Serialize, Deserialize, Type, Event)]
pub struct ProjectChanged(pub ProjectState);

#[derive(Debug, Clone, Serialize, Deserialize, Type, Event)]
pub struct SaveChanged(pub SaveStatus);

pub fn prepare(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder
        // This plugin has to be the first: a second start of the app ends here, before it has
        // begun anything else.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            bring_forward(app)
        }))
        // For choosing files and folders, from Rust only. The window has no permission for it.
        .plugin(tauri_plugin_dialog::init())
}

fn bring_forward(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        // These fail only when the window is closing.
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Makes a project in the MotionWright folder in Documents, and opens it.
#[tauri::command]
pub async fn create_project(name: String, shape: Shape) -> Result<ProjectState, String> {
    not_built()
}

#[tauri::command]
pub async fn open_project(folder: String) -> Result<ProjectState, String> {
    not_built()
}

/// Lets the user pick a project's folder, and opens it. The answer is empty if they pick none.
#[tauri::command]
pub async fn choose_project() -> Result<Option<ProjectState>, String> {
    not_built()
}

/// Saves what is not saved yet, then closes the project.
#[tauri::command]
pub async fn close_project() -> Result<(), String> {
    not_built()
}

/// The projects opened before, the latest first.
#[tauri::command]
pub async fn recent_projects() -> Result<Vec<RecentProject>, String> {
    not_built()
}

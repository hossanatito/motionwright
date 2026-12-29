//! Changing the open project, and taking changes back.

use mw_project::EditRequest;
use tauri::AppHandle;

use super::project::{ProjectState, with_current};

/// Makes all the edits in the request, or none of them. They are one undo step.
#[tauri::command]
pub async fn apply_edit(app: AppHandle, request: EditRequest) -> Result<ProjectState, String> {
    with_current(&app, move |current| current.get()?.apply(&request)).await
}

/// Takes back the last step. With nothing to undo, the state stays as it is.
#[tauri::command]
pub async fn undo(app: AppHandle) -> Result<ProjectState, String> {
    with_current(&app, |current| current.get()?.undo()).await
}

/// Does the last undone step again. With nothing to redo, the state stays as it is.
#[tauri::command]
pub async fn redo(app: AppHandle) -> Result<ProjectState, String> {
    with_current(&app, |current| current.get()?.redo()).await
}

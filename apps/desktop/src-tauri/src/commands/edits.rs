//! Changing the open project, and taking changes back.

#![expect(unused_variables, reason = "these commands are stand-ins")]

use mw_project::EditRequest;

use super::not_built;
use super::project::ProjectState;

/// Makes all the edits in the request, or none of them. They are one undo step.
#[tauri::command]
pub async fn apply_edit(request: EditRequest) -> Result<ProjectState, String> {
    not_built()
}

/// Takes back the last step. With nothing to undo, the state stays as it is.
#[tauri::command]
pub async fn undo() -> Result<ProjectState, String> {
    not_built()
}

/// Does the last undone step again. With nothing to redo, the state stays as it is.
#[tauri::command]
pub async fn redo() -> Result<ProjectState, String> {
    not_built()
}

//! Fetching Chrome and FFmpeg the first time the app is used.

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::Wry;
use tauri_specta::Event;

use super::not_built;

/// How far the app is with getting the programs it needs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SetupState {
    /// So many bytes have to be downloaded.
    Needed {
        #[specta(type = u32)]
        bytes: u64,
    },
    /// `what` is the program's name, for the user. `done` and `total` are bytes, of all the
    /// downloads together.
    Downloading {
        what: String,
        #[specta(type = u32)]
        done: u64,
        #[specta(type = u32)]
        total: u64,
    },
    /// The downloads are being checked and unpacked.
    Checking,
    Ready,
    /// `reason` is written for the user. `start_setup` tries again.
    Failed {
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, Event)]
pub struct SetupChanged(pub SetupState);

pub fn prepare(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder
}

#[tauri::command]
pub async fn setup_status() -> Result<SetupState, String> {
    not_built()
}

/// Starts to fetch what is missing, unless that is under way already. It answers at once; the
/// rest is told by `SetupChanged`.
#[tauri::command]
pub async fn start_setup() -> Result<(), String> {
    not_built()
}

//! Fetching Chrome and FFmpeg the first time the app is used.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{Manager, State, Wry, plugin};
use tauri_specta::Event;

use crate::helper_host::HelperHost;
use crate::log_file;
use crate::programs::{Programs, Source};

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

/// Adds `Programs` to the app's state, and starts the log before anything can go wrong.
pub fn prepare(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    let plugin = plugin::Builder::<Wry>::new("programs").setup(|app, _| {
        let folder = app.path().app_local_data_dir()?;
        log_file::start(&folder.join("logs"));
        log::info!("MotionWright {} starts", app.package_info().version);

        let helper = app.state::<Arc<HelperHost>>().inner().clone();
        let source = Source::of_this_computer(&folder.join("tools"), |name| std::env::var_os(name));
        let (programs, mut changes) = Programs::new(helper, source);
        app.manage(Arc::new(programs));

        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            while let Some(state) = changes.recv().await {
                // This fails only when the window is gone.
                let _ = SetupChanged(state).emit(&app);
            }
        });
        Ok(())
    });
    builder.plugin(plugin.build())
}

#[tauri::command]
pub async fn setup_status(programs: State<'_, Arc<Programs>>) -> Result<SetupState, String> {
    Ok(programs.setup_state())
}

/// Starts to fetch what is missing, unless that is under way already. It answers at once; the
/// rest is told by `SetupChanged`.
#[tauri::command]
pub async fn start_setup(programs: State<'_, Arc<Programs>>) -> Result<(), String> {
    let programs = programs.inner().clone();
    tauri::async_runtime::spawn(async move { programs.set_up().await });
    Ok(())
}

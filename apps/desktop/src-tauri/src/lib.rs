//! The MotionWright window. Work that does not need a window belongs in `crates/`.

mod commands;
mod helper_host;
mod log_file;
mod preview_server;
mod programs;
mod show_in_folder;
mod window;

use std::path::Path;
use std::sync::Arc;

use mw_runtime::HelperConfig;
use tauri::{App, Manager, RunEvent, Wry};
use tauri_specta::{Event, collect_commands, collect_events};
use tokio::sync::mpsc::UnboundedReceiver;

use commands::app::{HelperStatus, HelperStatusChanged};
use helper_host::HelperHost;
use preview_server::PreviewServer;

pub fn run() {
    let api = api();
    let (host, changes) = HelperHost::new();
    let host = Arc::new(host);
    let closing_host = host.clone();
    let mut context = tauri::generate_context!();
    let last_port = dirs::data_local_dir().map(|folder| {
        folder
            .join(&context.config().identifier)
            .join("preview-port")
    });
    let (previews, listener) = PreviewServer::new(last_port.as_deref());
    previews.close_off(context.config_mut(), tauri::is_dev());
    commands::prepare(tauri::Builder::default())
        .invoke_handler(api.invoke_handler())
        // State that commands use is added here and in `commands::prepare`, not in `setup`,
        // because the window can call a command as soon as it exists.
        .manage(host.clone())
        .manage(previews.clone())
        .setup(move |app| {
            api.mount_events(app)?;
            start_helper(app, host, changes)?;
            if let Some(listener) = listener {
                tauri::async_runtime::spawn(previews.serve(listener));
            }
            window::open(app.handle());
            Ok(())
        })
        .build(context)
        .expect("could not start MotionWright")
        .run(move |_, event| {
            if let RunEvent::Exit = event {
                tauri::async_runtime::block_on(closing_host.stop());
            }
        });
}

/// Everything the window can call and listen to.
fn api() -> tauri_specta::Builder<Wry> {
    tauri_specta::Builder::new()
        .commands(collect_commands![
            commands::app::app_status,
            commands::app::retry_helper,
            commands::app::show_licences,
            commands::project::create_project,
            commands::project::open_project,
            commands::project::choose_project,
            commands::project::close_project,
            commands::project::recent_projects,
            commands::quit::quit_without_saving,
            commands::quit::quit_blocked_shown,
            commands::quit::ready_to_close,
            commands::edits::apply_edit,
            commands::edits::undo,
            commands::edits::redo,
            commands::graphics::graphic_templates,
            commands::graphics::add_graphic,
            commands::graphics::copy_graphic,
            commands::media::choose_media,
            commands::media::import_media,
            commands::media::media_view,
            commands::media::sound_url,
            commands::preview::prepare_graphic,
            commands::export::start_export,
            commands::export::cancel_export,
            commands::export::show_export,
            commands::setup::setup_status,
            commands::setup::start_setup,
        ])
        .events(collect_events![
            commands::app::HelperStatusChanged,
            commands::project::ProjectChanged,
            commands::project::SaveChanged,
            commands::quit::Closing,
            commands::quit::QuitBlocked,
            commands::media::ImportChanged,
            commands::media::MediaViewChanged,
            commands::preview::GraphicRendered,
            commands::preview::GraphicFailed,
            commands::export::ExportChanged,
            commands::setup::SetupChanged,
        ])
}

/// Starts the helper in the background and tells the window how it is doing.
fn start_helper(
    app: &App,
    host: Arc<HelperHost>,
    mut changes: UnboundedReceiver<HelperStatus>,
) -> tauri::Result<()> {
    // The folder that `prepare-runtime.mjs` fills. An installed app has it beside the program,
    // and the build puts a copy beside the program too.
    let config = helper_config(&app.path().resource_dir()?.join("runtime"));
    tauri::async_runtime::spawn(async move { host.run(config).await });

    let handle = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        while let Some(status) = changes.recv().await {
            // This fails only when the window is gone.
            let _ = HelperStatusChanged(status).emit(&handle);
        }
    });
    Ok(())
}

fn helper_config(runtime: &Path) -> HelperConfig {
    let node = if cfg!(windows) { "node.exe" } else { "node" };
    HelperConfig::new(runtime.join(node), runtime.join("helper.mjs"))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::path::Path;

    use serde_json::Value;
    use specta_typescript::Typescript;

    const BINDINGS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../src/generated/bindings.ts");

    fn export(path: &Path) {
        super::api().export(Typescript::default(), path).unwrap();
    }

    /// The texts between double quotes.
    fn quoted(text: &str) -> impl Iterator<Item = &str> {
        text.split('"').skip(1).step_by(2)
    }

    #[test]
    fn every_command_is_named_in_every_place() {
        let build = include_str!("../build.rs");
        let (_, named) = build.split_once(".commands(&[").unwrap();
        let (named, _) = named.split_once(']').unwrap();
        let named = BTreeSet::from_iter(quoted(named).map(String::from));

        let capability: Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        let allowed = capability["permissions"].as_array().unwrap().iter();
        let allowed: BTreeSet<String> = allowed
            .filter_map(|name| name.as_str()?.strip_prefix("allow-"))
            .map(|name| name.replace('-', "_"))
            .collect();

        let bindings = std::fs::read_to_string(BINDINGS).unwrap();
        let generated: BTreeSet<String> = bindings
            .split("__TAURI_INVOKE<")
            .skip(1)
            .filter_map(|call| quoted(call).next().map(String::from))
            .collect();

        assert!(!named.is_empty());
        assert_eq!(named, allowed, "build.rs and capabilities/default.json");
        assert_eq!(named, generated, "build.rs and the generated bindings");
    }

    #[test]
    fn bindings_are_up_to_date() {
        let folder = tempfile::tempdir().unwrap();
        let fresh = folder.path().join("bindings.ts");
        export(&fresh);
        assert!(
            std::fs::read_to_string(fresh).unwrap() == std::fs::read_to_string(BINDINGS).unwrap(),
            "src/generated/bindings.ts is out of date. Write it again with \
             `cargo test -p motionwright-desktop -- --ignored write_bindings`"
        );
    }

    #[test]
    #[ignore = "this writes src/generated/bindings.ts; run it after changing a command"]
    fn write_bindings() {
        export(Path::new(BINDINGS));
    }
}

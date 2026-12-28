//! The MotionWright window. Work that does not need a window belongs in `crates/`.

mod commands;
mod helper_host;

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use mw_runtime::HelperConfig;
use tauri::{App, Manager, Wry};
use tauri_specta::{Event, collect_commands, collect_events};

use commands::HelperStatusChanged;
use helper_host::HelperHost;

/// How long the helper has to answer when it starts.
const HELPER_START_LIMIT: Duration = Duration::from_secs(15);

pub fn run() {
    let api = api();
    tauri::Builder::default()
        .invoke_handler(api.invoke_handler())
        .setup(move |app| {
            api.mount_events(app)?;
            start_helper(app)?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("could not start MotionWright");
}

/// Everything the window can call and listen to.
fn api() -> tauri_specta::Builder<Wry> {
    tauri_specta::Builder::new()
        .commands(collect_commands![
            commands::app_status,
            commands::retry_helper
        ])
        .events(collect_events![commands::HelperStatusChanged])
}

/// Starts the helper in the background and tells the window how it is doing.
fn start_helper(app: &App) -> tauri::Result<()> {
    // The folder that `prepare-runtime.mjs` fills. An installed app has it beside the program,
    // and the build puts a copy beside the program too.
    let runtime = app.path().resource_dir()?.join("runtime");
    let handle = app.handle().clone();
    let host = Arc::new(HelperHost::new(move |status| {
        // This fails only when the window is gone.
        let _ = HelperStatusChanged(status).emit(&handle);
    }));
    app.manage(host.clone());
    tauri::async_runtime::spawn(async move { host.run(helper_config(&runtime)).await });
    Ok(())
}

fn helper_config(runtime: &Path) -> HelperConfig {
    HelperConfig {
        node: runtime.join(if cfg!(windows) { "node.exe" } else { "node" }),
        script: runtime.join("helper.mjs"),
        env: Vec::new(),
        start_timeout: HELPER_START_LIMIT,
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use specta_typescript::Typescript;

    const BINDINGS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../src/generated/bindings.ts");

    fn export(path: &Path) {
        super::api().export(Typescript::default(), path).unwrap();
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

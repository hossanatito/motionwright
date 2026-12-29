fn main() {
    // `prepare-runtime.mjs` fills this folder before the app is built or run. Compiling and
    // testing need it only to exist.
    std::fs::create_dir_all("resources/runtime").expect("could not create resources/runtime");

    // Naming the commands here means the window may call only those that
    // `capabilities/default.json` allows. Every new command goes in both places.
    let commands = tauri_build::AppManifest::new().commands(&[
        "app_status",
        "retry_helper",
        "create_project",
        "open_project",
        "choose_project",
        "close_project",
        "recent_projects",
        "quit_without_saving",
        "quit_blocked_shown",
        "ready_to_close",
        "apply_edit",
        "undo",
        "redo",
        "graphic_templates",
        "add_graphic",
        "copy_graphic",
        "choose_media",
        "import_media",
        "media_view",
        "sound_url",
        "prepare_graphic",
        "start_export",
        "cancel_export",
        "show_export",
        "setup_status",
        "start_setup",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands))
        .expect("could not prepare the Tauri build");

    // Tauri gives this only to the app itself. Without it Windows does not start the example that
    // the checks use, as the older controls lack a function that Tauri needs.
    if std::env::var("CARGO_CFG_TARGET_ENV").is_ok_and(|env| env == "msvc") {
        println!("cargo:rustc-link-arg-examples=/MANIFEST:EMBED");
        println!(
            "cargo:rustc-link-arg-examples=/MANIFESTDEPENDENCY:type='win32' \
             name='Microsoft.Windows.Common-Controls' version='6.0.0.0' \
             processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'"
        );
    }
}

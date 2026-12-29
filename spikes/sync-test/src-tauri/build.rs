use std::fs::create_dir_all;

fn main() {
    // Compiling needs these folders only to exist. `npm run build:page` fills the first and
    // `app/installer-files.mjs` the others, before the app is built to be used.
    for folder in ["../app/dist", "files/material", "files/licences"] {
        create_dir_all(folder).unwrap_or_else(|error| panic!("could not create {folder}: {error}"));
    }

    // Naming the commands here means the window may call only those in `capabilities/default.json`.
    let commands = tauri_build::AppManifest::new().commands(&[
        "machine_info",
        "capture",
        "save_report",
        "file_answers",
        "watch_window_thread",
        "window_thread_wait",
        "finish",
        "watch_players",
        "player_events",
        "software_argument",
        "in_software_window",
        "next_task",
        "task_done",
        "keep_awake",
        "save_cause",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands))
        .expect("could not prepare the Tauri build");
}

use std::fs::create_dir_all;

fn main() {
    // Compiling needs these folders only to exist. `tools/build-material.mjs` fills the first and
    // `npm run build:page` the second, before the app is built to be used.
    for folder in ["../app/public/material", "../app/dist"] {
        create_dir_all(folder).unwrap_or_else(|error| panic!("could not create {folder}: {error}"));
    }

    // Naming the commands here means the window may call only those in `capabilities/default.json`.
    let commands = tauri_build::AppManifest::new().commands(&[
        "machine_info",
        "capture",
        "save_report",
        "finish",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands))
        .expect("could not prepare the Tauri build");
}

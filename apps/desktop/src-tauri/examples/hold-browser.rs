//! For `scripts/smoke.mjs` on Windows, and in no installer: opens WebView2 with the app's data
//! folder and other browser arguments than the app's, and holds it until its input is closed. For
//! that long WebView2 refuses the app's window, as it does right after an update.

use std::io::{Read, stdin};
use std::thread;

use tauri::{WebviewUrl, WebviewWindowBuilder};

fn main() {
    // The app's own identifier, so also its data folder. None of its plugins, so it can run beside
    // the app.
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    tauri::Builder::default()
        .setup(|app| {
            let app = app.handle().clone();
            thread::spawn(move || {
                let url = WebviewUrl::External("about:blank".parse().expect("an address"));
                // With no arguments of ours it gets those of wry.
                let window = WebviewWindowBuilder::new(&app, "holder", url);
                if let Err(error) = window.visible(false).build() {
                    eprintln!("The browser could not be held: {error}");
                    app.exit(1);
                    return;
                }
                println!("holding");
                let _ = stdin().read_to_end(&mut Vec::new());
                app.exit(0);
            });
            Ok(())
        })
        .run(context)
        .expect("could not start");
}

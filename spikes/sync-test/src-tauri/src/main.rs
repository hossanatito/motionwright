//! The sync test's window. The test itself is the page in `app/`; this program gives it its files,
//! pictures of the window, facts about the computer, and a place to write the report.
//!
//! `--auto <report path>` runs the test without a click, writes the report there and ends with 0,
//! whatever the verdict, or with 1 when no report could be written.

// No console window beside the test.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod capture;
mod files;
mod pulse;
mod state;

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use std::{env, fs, process, thread};

use files::{Answered, Answers};
use pulse::{Pulse, Wait};
use serde::Serialize;
use sysinfo::{CpuRefreshKind, MemoryRefreshKind, RefreshKind, System};
use tauri::{
    AppHandle, Builder, Manager, RunEvent, State, UriSchemeContext, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent, Wry,
};

const WINDOW: &str = "main";

/// Wry's own arguments, which these replace, with sound allowed to start without a click.
const BROWSER_ARGUMENTS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required";

/// An `--auto` run that has written nothing by now never will. The test takes three to four minutes.
const AUTO_LIMIT: Duration = Duration::from_secs(9 * 60);

/// Where `--auto` asked for the report, or nothing when a person runs the test.
struct AutoReport(Option<PathBuf>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MachineInfo {
    cpu: String,
    memory_gb: f64,
    os: String,
    webview: String,
    /// Nothing when this system cannot tell.
    sound_output: Option<bool>,
    /// Muted or at zero volume.
    sound_muted: Option<bool>,
    on_battery: Option<bool>,
}

#[tauri::command(async)]
fn machine_info() -> MachineInfo {
    let system = System::new_with_specifics(
        RefreshKind::nothing()
            .with_cpu(CpuRefreshKind::nothing())
            .with_memory(MemoryRefreshKind::nothing().with_ram()),
    );
    let (cpu, memory) = system.as_ref().map_or_else(
        |_| Default::default(),
        |system| {
            let cpu = system
                .cpus()
                .first()
                .map(|cpu| cpu.brand().trim().to_owned());
            (cpu.unwrap_or_default(), system.total_memory())
        },
    );
    let gigabytes = memory as f64 / f64::from(1 << 30);
    MachineInfo {
        cpu,
        memory_gb: (gigabytes * 10.0).round() / 10.0,
        os: format!(
            "{} ({})",
            System::long_os_version().unwrap_or_else(|_| env::consts::OS.into()),
            System::kernel_version().unwrap_or_default()
        ),
        webview: tauri::webview_version().unwrap_or_default(),
        sound_output: state::sound_output(),
        sound_muted: state::sound_muted(),
        on_battery: state::on_battery(),
    }
}

/// The answer is raw bytes: a picture sent as JSON would be several times larger.
#[tauri::command(async)]
fn capture(window: WebviewWindow) -> Result<tauri::ipc::Response, String> {
    capture::capture(&window).map(tauri::ipc::Response::new)
}

/// Writes the report where `--auto` asked, or else on the desktop, and returns where.
#[tauri::command(async)]
fn save_report(app: AppHandle, auto: State<AutoReport>, json: String) -> Result<String, String> {
    let file = match &auto.0 {
        Some(file) => file.clone(),
        None => {
            let folder = app
                .path()
                .desktop_dir()
                .or_else(|_| app.path().document_dir());
            free_name(&folder.map_err(|error| error.to_string())?)
        }
    };
    let written = file
        .parent()
        .map_or(Ok(()), fs::create_dir_all)
        .and_then(|()| fs::write(&file, json));
    match written {
        Ok(()) => Ok(file.display().to_string()),
        Err(error) => Err(format!("The report could not be saved: {error}")),
    }
}

/// A name in `folder` that is not taken, so that an earlier result is never replaced.
fn free_name(folder: &Path) -> PathBuf {
    (1..)
        .map(|count| match count {
            1 => folder.join("MotionWright sync test result.json"),
            _ => folder.join(format!("MotionWright sync test result {count}.json")),
        })
        .find(|file| !file.exists())
        .expect("some number is free")
}

/// How the browser's requests for files were answered since this was last asked.
#[tauri::command(async)]
fn file_answers(answers: State<Answers>) -> Vec<Answered> {
    answers.take()
}

/// Watches from now on whether the window's thread is held up.
#[tauri::command(async)]
fn watch_window_thread(app: AppHandle) {
    Pulse::start(&app);
}

/// Stops that, and gives the longest wait.
#[tauri::command(async)]
fn window_thread_wait(pulse: State<Pulse>) -> Option<Wait> {
    pulse.stop()
}

#[tauri::command]
fn finish(app: AppHandle, code: i32) {
    app.exit(code);
}

/// The report path after `--auto`, or nothing when it is not there.
fn auto_report(mut arguments: impl Iterator<Item = String>) -> Result<Option<PathBuf>, String> {
    match arguments.find(|argument| argument == "--auto") {
        None => Ok(None),
        Some(_) => arguments
            .next()
            .map(|path| Some(path.into()))
            .ok_or_else(|| "--auto needs the path of the report to write".into()),
    }
}

/// Makes `scheme` serve a folder of the material without holding up the window.
fn serve_folder(
    builder: Builder<Wry>,
    scheme: &str,
    folder: &'static str,
    policy: Option<&'static str>,
) -> Builder<Wry> {
    builder.register_asynchronous_uri_scheme_protocol(
        scheme,
        move |context: UriSchemeContext<'_, Wry>, request, responder| {
            let asked = Instant::now();
            let app = context.app_handle().clone();
            let resources = app.path().resource_dir();
            tauri::async_runtime::spawn_blocking(move || {
                // Without a resource folder every file is simply missing, and the page says so.
                let folder = resources.unwrap_or_default().join(folder);
                let file = request.uri().path().to_owned();
                responder.respond(files::serve(&folder, &request, policy));
                app.state::<Answers>().answered(&file, asked.elapsed());
                let window = app.clone();
                // This fails only when the program is ending.
                let _ = app.run_on_main_thread(move || {
                    window
                        .state::<Answers>()
                        .window_had_time(&file, asked.elapsed());
                });
            });
        },
    )
}

fn main() {
    let auto = auto_report(env::args().skip(1)).unwrap_or_else(|problem| {
        eprintln!("{problem}");
        process::exit(1);
    });
    let is_auto = auto.is_some();
    if is_auto {
        thread::spawn(|| {
            thread::sleep(AUTO_LIMIT);
            eprintln!("The test did not finish in time.");
            process::exit(1);
        });
    }

    let builder = Builder::default();
    let builder = serve_folder(builder, "material", "material", None);
    let builder = serve_folder(
        builder,
        "graphic",
        "material/preview",
        Some(files::PREVIEW_POLICY),
    );
    builder
        .manage(AutoReport(auto))
        .manage(Answers::default())
        .manage(Pulse::default())
        .invoke_handler(tauri::generate_handler![
            machine_info,
            capture,
            save_report,
            file_answers,
            watch_window_thread,
            window_thread_wait,
            finish
        ])
        .on_window_event(|window, event| {
            // Minimised only for a moment still counts, and WebView2 does not tell its page.
            if matches!(event, WindowEvent::Resized(_))
                && window.is_minimized().unwrap_or(false)
                && let Some(webview) = window.get_webview_window(WINDOW)
            {
                // This fails only when the window is closing.
                let _ = webview.eval("window.dispatchEvent(new Event('sync-test-minimised'))");
            }
        })
        .setup(move |app| {
            WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::default())
                .title("MotionWright Sync Test")
                .inner_size(1280.0, 800.0)
                .maximized(true)
                .additional_browser_args(BROWSER_ARGUMENTS)
                .initialization_script(format!("window.syncTestAuto = {is_auto};"))
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("could not start the sync test")
        .run(move |_, event| {
            // Closing the window ends an automatic run without a report.
            if let RunEvent::ExitRequested { code: None, .. } = event
                && is_auto
            {
                process::exit(1);
            }
        });
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use super::{auto_report, free_name};

    fn arguments(list: &[&str]) -> impl Iterator<Item = String> {
        list.iter().map(ToString::to_string)
    }

    #[test]
    fn auto_takes_the_path_that_follows_it() {
        assert_eq!(auto_report(arguments(&[])), Ok(None));
        assert_eq!(
            auto_report(arguments(&["--auto", "out/report.json"])),
            Ok(Some(PathBuf::from("out/report.json")))
        );
        assert!(auto_report(arguments(&["--auto"])).is_err());
    }

    #[test]
    fn an_earlier_result_is_not_replaced() {
        let folder = tempfile::tempdir().unwrap();
        let first = free_name(folder.path());
        fs::write(&first, "{}").unwrap();
        let second = free_name(folder.path());
        assert_ne!(first, second);
        assert_eq!(
            second.file_name().unwrap(),
            "MotionWright sync test result 2.json"
        );
    }

    /// Tauri refuses a command that is missing from either list, and only when the app runs.
    #[test]
    fn the_window_may_call_every_command() {
        let (_, after) = include_str!("main.rs")
            .split_once("generate_handler![")
            .expect("the commands");
        let (names, _) = after.split_once(']').expect("the end of the commands");
        let names: Vec<_> = names
            .split(',')
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(|name| name.rsplit("::").next().expect("a name"))
            .collect();
        assert!(!names.is_empty());
        for name in names {
            let permission = format!("\"allow-{}\"", name.replace('_', "-"));
            assert!(
                include_str!("../build.rs").contains(&format!("\"{name}\"")),
                "build.rs does not name {name}"
            );
            assert!(
                include_str!("../capabilities/default.json").contains(&permission),
                "capabilities/default.json lacks {permission}"
            );
        }
    }
}

//! The sync test's window. The test itself is the page in `app/`; this program gives it its files,
//! pictures of the window, facts about the computer, and a place to write the report.
//!
//! `--auto <report path>` runs the test without a click, writes the report there and ends with 0,
//! whatever the verdict, or with 1 when no report could be written.
//!
//! `--find-cause` with it plays the test's minute in several ways instead, to find what stops the
//! video. `--rounds <count>` and `--seconds <count>` make that shorter. What is saved after each
//! run is then beside the report, as a text.

// No console window beside the test.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod capture;
mod files;
mod players;
mod pulse;
mod relay;
mod state;

use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError, mpsc};
use std::time::{Duration, Instant};
use std::{env, fs, process, thread};

use files::{Answered, Answers};
use players::{PlayerEvent, Players, SOFTWARE_DECODING};
use pulse::{Pulse, Wait};
use relay::Relay;
use serde::Serialize;
use sysinfo::{CpuRefreshKind, MemoryRefreshKind, RefreshKind, System};
use tauri::{
    AppHandle, Builder, Manager, RunEvent, State, UriSchemeContext, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent, Wry,
};

const WINDOW: &str = "main";
/// The second window, whose browser decodes video in software. It is made when it is first needed.
const SOFTWARE_WINDOW: &str = "software";

/// Wry's own arguments, which these replace, with sound allowed to start without a click.
const BROWSER_ARGUMENTS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required";

/// An `--auto` run that has written nothing by now never will. The test takes three to four minutes.
const AUTO_LIMIT: Duration = Duration::from_secs(9 * 60);

/// The second window's page gives up on a run well before this.
const TASK_LIMIT: Duration = Duration::from_secs(5 * 60);

/// Where `--auto` asked for the report, or nothing when a person runs the test.
struct AutoReport(Option<PathBuf>);

/// How much to play when finding the cause without a click.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
struct CauseSize {
    rounds: u32,
    seconds: u32,
}

impl CauseSize {
    /// Longer than it can take when all goes well.
    fn limit(self) -> Duration {
        let runs = u64::from(self.rounds) * 3;
        AUTO_LIMIT + Duration::from_secs(runs * (u64::from(self.seconds) + 30))
    }
}

/// The file of the session that was saved last, and when that session began.
#[derive(Default)]
struct CauseFile(Mutex<Option<(String, PathBuf)>>);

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
        None => free_name(&desktop(&app)?, "MotionWright sync test result", "json"),
    };
    write(&file, &json)
}

/// Writes all that a session of finding the cause has found so far, over what it wrote before.
#[tauri::command(async)]
fn save_cause(
    app: AppHandle,
    auto: State<AutoReport>,
    saved: State<CauseFile>,
    session: String,
    text: String,
) -> Result<String, String> {
    let mut saved = saved.0.lock().unwrap_or_else(PoisonError::into_inner);
    let file = match (&*saved, &auto.0) {
        (Some((of, file)), _) if *of == session => file.clone(),
        (_, Some(report)) => report.with_extension("txt"),
        _ => free_name(&desktop(&app)?, "MotionWright freeze result", "txt"),
    };
    let place = write(&file, &text)?;
    *saved = Some((session, file));
    Ok(place)
}

fn desktop(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .desktop_dir()
        .or_else(|_| app.path().document_dir())
        .map_err(|error| error.to_string())
}

/// Writes a file whole or not at all, so that an earlier one is not lost when this goes wrong.
fn write(file: &Path, text: &str) -> Result<String, String> {
    let unfinished = file.with_added_extension("part");
    file.parent()
        .map_or(Ok(()), fs::create_dir_all)
        .and_then(|()| fs::write(&unfinished, text))
        .and_then(|()| fs::rename(&unfinished, file))
        .map(|()| file.display().to_string())
        .map_err(|error| format!("The report could not be saved: {error}"))
}

/// A name in `folder` that is not taken, so that an earlier result is never replaced.
fn free_name(folder: &Path, name: &str, extension: &str) -> PathBuf {
    (1..)
        .map(|count| match count {
            1 => folder.join(format!("{name}.{extension}")),
            _ => folder.join(format!("{name} {count}.{extension}")),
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

/// Starts to listen anew to what the window's browser says of its video players.
#[tauri::command(async)]
fn watch_players(window: WebviewWindow) -> Result<(), String> {
    players::watch(&window)
}

#[tauri::command(async)]
fn player_events(window: WebviewWindow, players: State<Players>) -> Vec<PlayerEvent> {
    players.events(window.label())
}

/// Whether the window's browser was started with the argument for software decoding.
#[tauri::command(async)]
fn software_argument(window: WebviewWindow) -> Option<bool> {
    players::software_argument(&window)
}

/// Shows the second window in place of the first, has it do a task, and gives its answer.
#[tauri::command]
async fn in_software_window(app: AppHandle, task: String) -> Result<String, String> {
    let shown = show_software_window(&app).map_err(|error| error.to_string());
    let answer = match shown {
        Ok(()) => {
            let app = app.clone();
            tauri::async_runtime::spawn_blocking(move || app.state::<Relay>().ask(task, TASK_LIMIT))
                .await
                .unwrap_or_else(|error| Err(error.to_string()))
        }
        Err(error) => Err(error),
    };
    // Whatever happened, the main window comes back.
    show_instead(&app, WINDOW, SOFTWARE_WINDOW).map_err(|error| error.to_string())?;
    answer
}

fn show_software_window(app: &AppHandle) -> tauri::Result<()> {
    if app.get_webview_window(SOFTWARE_WINDOW).is_none() {
        // A browser takes its arguments only when it starts, and one with other arguments needs a
        // folder of its own.
        window(app, SOFTWARE_WINDOW)
            .additional_browser_args(&format!("{BROWSER_ARGUMENTS} {SOFTWARE_DECODING}"))
            .data_directory(app.path().app_local_data_dir()?.join("software"))
            .initialization_script("window.syncTestSoftware = true;")
            .build()?;
    }
    show_instead(app, SOFTWARE_WINDOW, WINDOW)
}

fn show_instead(app: &AppHandle, shown: &str, hidden: &str) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(shown) {
        window.show()?;
        window.set_focus()?;
    }
    if let Some(window) = app.get_webview_window(hidden) {
        window.hide()?;
    }
    Ok(())
}

/// In the second window: waits for a task.
#[tauri::command]
async fn next_task(app: AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<Relay>().next_task())
        .await
        .unwrap_or_else(|error| Err(error.to_string()))
}

#[tauri::command(async)]
fn task_done(relay: State<Relay>, answer: String) {
    relay.answer(answer);
}

/// Keeps the computer awake and its screen on, or no longer.
#[tauri::command(async)]
fn keep_awake(app: AppHandle, on: bool) -> Result<(), String> {
    let (send, receive) = mpsc::channel();
    app.run_on_main_thread(move || {
        // This fails only when the wait below has ended.
        let _ = send.send(state::keep_awake(on));
    })
    .map_err(|error| error.to_string())?;
    match receive.recv_timeout(Duration::from_secs(10)) {
        Ok(true) => Ok(()),
        _ => Err("The computer could not be kept awake.".into()),
    }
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

/// What to play after `--find-cause`, or nothing when it is not there.
fn auto_cause(arguments: &[String]) -> Result<Option<CauseSize>, String> {
    if !arguments.iter().any(|argument| argument == "--find-cause") {
        return Ok(None);
    }
    let number = |name: &str, usual: u32| {
        let Some(place) = arguments.iter().position(|argument| argument == name) else {
            return Ok(usual);
        };
        arguments
            .get(place + 1)
            .and_then(|given| given.parse().ok())
            .filter(|&number| number > 0)
            .ok_or_else(|| format!("{name} needs a number above zero"))
    };
    Ok(Some(CauseSize {
        rounds: number("--rounds", 5)?,
        seconds: number("--seconds", 60)?,
    }))
}

fn window<'a>(app: &'a AppHandle, label: &str) -> WebviewWindowBuilder<'a, Wry, AppHandle> {
    WebviewWindowBuilder::new(app, label, WebviewUrl::default())
        .title("MotionWright Sync Test")
        .inner_size(1280.0, 800.0)
        .maximized(true)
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
    let arguments: Vec<_> = env::args().skip(1).collect();
    let wanted =
        auto_report(arguments.iter().cloned()).and_then(|auto| Ok((auto, auto_cause(&arguments)?)));
    let (auto, cause) = wanted.unwrap_or_else(|problem| {
        eprintln!("{problem}");
        process::exit(1);
    });
    let is_auto = auto.is_some();
    if is_auto {
        thread::spawn(move || {
            thread::sleep(cause.map_or(AUTO_LIMIT, CauseSize::limit));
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
        .manage(Players::default())
        .manage(Relay::default())
        .manage(CauseFile::default())
        .invoke_handler(tauri::generate_handler![
            machine_info,
            capture,
            save_report,
            file_answers,
            watch_window_thread,
            window_thread_wait,
            finish,
            watch_players,
            player_events,
            software_argument,
            in_software_window,
            next_task,
            task_done,
            keep_awake,
            save_cause
        ])
        .on_window_event(move |window, event| {
            // Minimised only for a moment still counts, and WebView2 does not tell its page.
            if matches!(event, WindowEvent::Resized(_))
                && window.is_minimized().unwrap_or(false)
                && let Some(webview) = window.get_webview_window(window.label())
            {
                // This fails only when the window is closing.
                let _ = webview.eval("window.dispatchEvent(new Event('sync-test-minimised'))");
            }
            // The other window may be hidden, and must not live on by itself.
            if matches!(event, WindowEvent::CloseRequested { .. }) {
                window.app_handle().exit(i32::from(is_auto));
            }
        })
        .setup(move |app| {
            let cause = serde_json::to_string(&cause)?;
            window(app.handle(), WINDOW)
                .additional_browser_args(BROWSER_ARGUMENTS)
                .initialization_script(format!(
                    "window.syncTestAuto = {is_auto}; window.syncTestAutoCause = {cause};"
                ))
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

    use super::{CauseSize, auto_cause, auto_report, free_name, write};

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
        let name = || free_name(folder.path(), "MotionWright sync test result", "json");
        let first = name();
        fs::write(&first, "{}").unwrap();
        let second = name();
        assert_ne!(first, second);
        assert_eq!(
            second.file_name().unwrap(),
            "MotionWright sync test result 2.json"
        );
    }

    #[test]
    fn finding_the_cause_can_be_made_shorter() {
        let given = |list: &[&str]| auto_cause(&arguments(list).collect::<Vec<_>>());
        assert_eq!(given(&["--auto", "report.json"]), Ok(None));
        let usual = CauseSize {
            rounds: 5,
            seconds: 60,
        };
        assert_eq!(given(&["--find-cause"]), Ok(Some(usual)));
        let short = CauseSize {
            rounds: 1,
            seconds: 6,
        };
        let asked = given(&["--find-cause", "--rounds", "1", "--seconds", "6"]);
        assert_eq!(asked, Ok(Some(short)));
        for wrong in ["0", "many"] {
            assert!(given(&["--find-cause", "--rounds", wrong]).is_err());
        }
        assert!(given(&["--find-cause", "--seconds"]).is_err());
    }

    #[test]
    fn a_later_save_replaces_the_earlier_one_whole() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("new/result.txt");
        write(&file, "one run").unwrap();
        write(&file, "two").unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "two");
        assert_eq!(fs::read_dir(file.parent().unwrap()).unwrap().count(), 1);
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

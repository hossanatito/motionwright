use std::path::PathBuf;
use std::time::{Duration, Instant};

use mw_runtime::{Helper, HelperConfig, HelperError, Job, Progress};
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use tokio::net::TcpListener;
use tokio::time::timeout;

/// Far longer than anything here should take, even on a slow machine.
const PATIENCE: Duration = Duration::from_secs(30);

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join(name)
}

fn config(name: &str) -> HelperConfig {
    HelperConfig {
        start_timeout: PATIENCE,
        ..HelperConfig::new("node".into(), fixture(name))
    }
}

async fn start(config: HelperConfig) -> Helper {
    Helper::start(config)
        .await
        .expect("the helper should start")
}

async fn ask(helper: &Helper, method: &str, params: Value) -> Result<Value, HelperError> {
    timeout(PATIENCE, helper.request(method, params))
        .await
        .expect("the request should not hang")
}

async fn start_error(config: HelperConfig) -> HelperError {
    let started = timeout(PATIENCE, Helper::start(config))
        .await
        .expect("starting should not hang");
    match started {
        Ok(_) => panic!("the helper should not start"),
        Err(error) => error,
    }
}

/// A listener that a fixture connects to, to show that it is running.
async fn listen() -> (TcpListener, (String, String)) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port().to_string();
    (listener, ("PORT".to_string(), port))
}

/// Waits for a connection to end, which it does when its process ends.
async fn closed(mut connection: tokio::net::TcpStream) {
    // Windows reports the end of a killed process as a reset, which is an error here.
    let read = timeout(PATIENCE, connection.read(&mut [0; 1]))
        .await
        .expect("the process is still running");
    assert!(matches!(read, Ok(0) | Err(_)));
}

#[tokio::test]
async fn start_reads_hello() {
    let helper = start(config("good.mjs")).await;
    let info = helper.info();
    assert_eq!(info.protocol, 1);
    assert_eq!(info.helper_version, "9.8.7");
    assert!(info.node_version.starts_with('v'));
}

#[tokio::test]
async fn missing_node_is_cannot_start() {
    let mut config = config("good.mjs");
    config.node = fixture("no-such-node");
    let error = start_error(config).await;
    assert!(matches!(error, HelperError::CannotStart(_)), "{error:?}");
}

#[tokio::test]
async fn missing_script_is_cannot_start() {
    let error = start_error(config("no-such-script.mjs")).await;
    assert!(
        matches!(&error, HelperError::CannotStart(why) if why.contains("no-such-script.mjs")),
        "{error:?}"
    );
}

/// The user cannot do anything with a path or with what the system says. Those are for the log.
#[tokio::test]
async fn cannot_start_is_told_in_plain_words() {
    let mut no_node = config("good.mjs");
    no_node.node = fixture("no-such-node");
    for config in [no_node, config("no-such-script.mjs")] {
        let error = start_error(config).await;
        let HelperError::CannotStart(detail) = &error else {
            panic!("expected another error than {error:?}");
        };
        assert!(detail.contains("no-such-"), "{detail}");
        assert_eq!(
            error.to_string(),
            "The video engine could not be started. A file it needs is missing or cannot be used. \
             Installing MotionWright again should fix this."
        );
    }
}

#[tokio::test]
async fn script_that_fails_to_load_is_stopped_with_its_log() {
    let error = start_error(config("broken.mjs")).await;
    assert!(
        matches!(&error, HelperError::Stopped { code: Some(1), last_log }
            if last_log.contains("cannot load the engine")),
        "{error:?}"
    );
}

#[tokio::test]
async fn silent_helper_times_out() {
    let (listener, port) = listen().await;
    let mut config = config("silent.mjs");
    config.env.push(port);
    let limit = config.start_timeout;
    let starting = tokio::spawn(Helper::start(config));
    let connection = timeout(PATIENCE, listener.accept())
        .await
        .expect("the helper never ran")
        .unwrap();

    // The time is up only now that it runs, however long node took to start.
    tokio::time::pause();
    tokio::time::advance(limit).await;
    tokio::time::resume();
    let started = timeout(PATIENCE, starting).await;
    let error = started.expect("starting should not hang").unwrap().err();
    assert!(matches!(error, Some(HelperError::TimedOut)), "{error:?}");
    closed(connection.0).await;
}

#[tokio::test]
async fn crash_reports_last_log() {
    let helper = start(config("crash.mjs")).await;
    let (pending, crashing) = tokio::join!(
        ask(&helper, "wait", Value::Null),
        ask(&helper, "crash", Value::Null),
    );
    let later = ask(&helper, "echo", Value::Null).await;
    for result in [pending, crashing, later] {
        let Err(HelperError::Stopped { code, last_log }) = result else {
            panic!("expected Stopped, got {result:?}");
        };
        assert_eq!(code, Some(3));
        let lines: Vec<&str> = last_log.lines().collect();
        assert_eq!(lines.len(), 20);
        assert_eq!(lines.first(), Some(&"line 12"));
        assert_eq!(lines.last(), Some(&"boom"));
    }
    timeout(PATIENCE, helper.stopped()).await.unwrap();
}

// Node cannot close its own standard output on Windows, so only Unix can stage this. The
// parts it relies on are tested everywhere in `helper.rs`.
#[cfg(unix)]
#[tokio::test]
async fn helper_that_stops_answering_is_ended() {
    let helper = start(config("good.mjs")).await;
    let result = ask(&helper, "close-output", Value::Null).await;
    assert!(
        matches!(result, Err(HelperError::Stopped { .. })),
        "{result:?}"
    );
}

#[tokio::test]
async fn wrong_protocol_is_refused() {
    let error = start_error(config("wrong-protocol.mjs")).await;
    assert!(
        matches!(
            error,
            HelperError::WrongProtocol {
                expected: 1,
                found: 2
            }
        ),
        "{error:?}"
    );
}

#[tokio::test]
async fn path_with_spaces_and_accents() {
    let temp = tempfile::tempdir().unwrap();
    let folder = temp.path().join("Zoë Smith");
    std::fs::create_dir(&folder).unwrap();
    let script = folder.join("good.mjs");
    std::fs::copy(fixture("good.mjs"), &script).unwrap();

    let mut config = config("good.mjs");
    config.script = script;
    let helper = start(config).await;
    let said = ask(&helper, "echo", json!("Zoë \u{2028} 🎬")).await;
    assert_eq!(said.unwrap(), json!("Zoë \u{2028} 🎬"));
}

#[tokio::test]
async fn environment_is_passed_on_with_tracking_off() {
    let mut config = config("good.mjs");
    config.env.push(("MW_TEST".into(), "yes".into()));
    config.env.push(("DO_NOT_TRACK".into(), "0".into()));
    let helper = start(config).await;
    for (name, value) in [
        ("MW_TEST", "yes"),
        ("DO_NOT_TRACK", "1"),
        ("HYPERFRAMES_NO_TELEMETRY", "1"),
    ] {
        assert_eq!(
            ask(&helper, "env", json!(name)).await.unwrap(),
            json!(value)
        );
    }
}

/// Options meant for some other Node program must not change how the helper runs.
#[tokio::test]
async fn node_options_are_not_passed_on() {
    let mut config = config("good.mjs");
    config
        .env
        .push(("NODE_OPTIONS".into(), "--no-warnings".into()));
    let helper = start(config).await;
    assert_eq!(
        ask(&helper, "env", json!("NODE_OPTIONS")).await.unwrap(),
        Value::Null
    );
}

#[tokio::test]
async fn answers_match_requests_out_of_order() {
    let helper = start(config("good.mjs")).await;
    let (first, second) = tokio::join!(
        ask(&helper, "pair", json!("first")),
        ask(&helper, "pair", json!("second")),
    );
    assert_eq!(first.unwrap(), json!("first"));
    assert_eq!(second.unwrap(), json!("second"));
}

#[tokio::test]
async fn stray_stdout_line_is_ignored() {
    let helper = start(config("good.mjs")).await;
    assert_eq!(
        ask(&helper, "noisy", Value::Null).await.unwrap(),
        json!("heard")
    );
}

#[tokio::test]
async fn error_answers_become_errors() {
    let helper = start(config("good.mjs")).await;
    let refused = ask(&helper, "refuse", Value::Null).await;
    assert!(
        matches!(&refused, Err(HelperError::Remote { code: -32601, message })
            if message == "unknown method: refuse"),
        "{refused:?}"
    );
    let gave_up = ask(&helper, "give-up", Value::Null).await;
    assert!(
        matches!(gave_up, Err(HelperError::Cancelled)),
        "{gave_up:?}"
    );
    let runs_on = ask(&helper, "never-stops", Value::Null).await;
    assert!(
        matches!(runs_on, Err(HelperError::NotStopped)),
        "{runs_on:?}"
    );
}

#[tokio::test]
async fn dropping_a_request_cancels_it() {
    let helper = start(config("good.mjs")).await;
    // Answered requests are not cancelled. This one has id 2, after hello.
    ask(&helper, "echo", Value::Null).await.unwrap();
    let unanswered = timeout(
        Duration::from_millis(50),
        helper.request("wait", Value::Null),
    );
    assert!(unanswered.await.is_err());
    assert_eq!(
        ask(&helper, "cancelled-so-far", Value::Null).await.unwrap(),
        json!([3])
    );
}

async fn finish(job: Job) -> Result<Value, HelperError> {
    timeout(PATIENCE, job.finished())
        .await
        .expect("the job should not hang")
}

#[tokio::test]
async fn a_job_tells_its_progress_and_then_its_result() {
    let helper = start(config("good.mjs")).await;
    let mut job = helper.job("count", json!(3));
    let mut heard = Vec::new();
    // The progress ends when the job does.
    while let Some(progress) = timeout(PATIENCE, job.progress().recv()).await.unwrap() {
        heard.push((progress.done, progress.total));
    }
    assert_eq!(heard, [(1, 3), (2, 3), (3, 3)]);
    assert_eq!(finish(job).await.unwrap(), json!("counted"));
}

#[tokio::test]
async fn a_job_whose_progress_nobody_reads_still_ends() {
    let helper = start(config("good.mjs")).await;
    let job = helper.job("count", json!(10_000));
    assert_eq!(finish(job).await.unwrap(), json!("counted"));
}

#[tokio::test]
async fn a_cancelled_job_finishes_once_the_work_has_stopped() {
    let helper = start(config("good.mjs")).await;
    let mut job = helper.job("work", Value::Null);
    let first = timeout(PATIENCE, job.progress().recv()).await.unwrap();
    let message = Some("drawing".to_string());
    assert_eq!(
        first,
        Some(Progress {
            done: 1,
            total: 9,
            message
        })
    );

    job.cancel();
    job.cancel();
    let outcome = finish(job).await;
    assert!(
        matches!(outcome, Err(HelperError::Cancelled)),
        "{outcome:?}"
    );
    let stopped = ask(&helper, "has-stopped", Value::Null).await;
    assert_eq!(stopped.unwrap(), json!(true));
    // It was asked once. The job has id 2, after hello.
    let asked = ask(&helper, "cancelled-so-far", Value::Null).await;
    assert_eq!(asked.unwrap(), json!([2]));
}

#[tokio::test]
async fn dropping_a_job_cancels_it() {
    let helper = start(config("good.mjs")).await;
    drop(helper.job("wait", Value::Null));
    let asked = ask(&helper, "cancelled-so-far", Value::Null).await;
    assert_eq!(asked.unwrap(), json!([2]));
}

#[tokio::test]
async fn a_job_ends_with_its_helper() {
    let helper = start(config("crash.mjs")).await;
    let mut job = helper.job("wait", Value::Null);
    let _ = ask(&helper, "crash", Value::Null).await;
    let later = helper.job("wait", Value::Null);
    assert_eq!(
        timeout(PATIENCE, job.progress().recv()).await.unwrap(),
        None
    );
    for job in [job, later] {
        let outcome = finish(job).await;
        assert!(
            matches!(outcome, Err(HelperError::Stopped { code: Some(3), .. })),
            "{outcome:?}"
        );
    }
}

#[tokio::test]
async fn stop_closes_input_and_lets_the_helper_exit() {
    let temp = tempfile::tempdir().unwrap();
    let mark = temp.path().join("mark");
    let mut config = config("good.mjs");
    config
        .env
        .push(("MARK".into(), mark.to_str().unwrap().into()));
    let helper = start(config).await;
    let asked = Instant::now();
    timeout(PATIENCE, helper.stop()).await.unwrap();
    assert_eq!(std::fs::read_to_string(mark).unwrap(), "input closed");
    // Nothing is waited for when there is nothing to clean up.
    assert!(
        asked.elapsed() < Duration::from_secs(5),
        "{:?}",
        asked.elapsed()
    );
}

/// The helper gives its cancelled jobs up to 6 seconds to stop before it leaves.
#[tokio::test]
async fn stop_waits_for_a_helper_that_is_still_cleaning_up() {
    let temp = tempfile::tempdir().unwrap();
    let mark = temp.path().join("mark");
    let mut config = config("good.mjs");
    config
        .env
        .push(("MARK".into(), mark.to_str().unwrap().into()));
    config.env.push(("CLEANUP_MS".into(), "4000".into()));
    let helper = start(config).await;
    timeout(PATIENCE, helper.stop()).await.unwrap();
    assert_eq!(std::fs::read_to_string(mark).unwrap(), "input closed");
}

#[tokio::test]
async fn stop_kills_a_helper_that_stays() {
    let (listener, port) = listen().await;
    let mut config = config("good.mjs");
    config.env.push(port);
    let helper = start(config).await;
    let connection = timeout(PATIENCE, listener.accept()).await.unwrap().unwrap();
    timeout(PATIENCE, helper.stop()).await.unwrap();
    closed(connection.0).await;
}

#[tokio::test]
async fn dropping_helper_ends_process() {
    let (listener, port) = listen().await;
    let mut config = config("good.mjs");
    config.env.push(port);
    let helper = start(config).await;
    let connection = timeout(PATIENCE, listener.accept()).await.unwrap().unwrap();
    drop(helper);
    closed(connection.0).await;
}

/// A helper that is asked often whether it is stuck, and soon taken to be.
fn impatient() -> HelperConfig {
    HelperConfig {
        ping_every: Duration::from_millis(100),
        ping_limit: Duration::from_millis(1500),
        ..config("good.mjs")
    }
}

#[tokio::test]
async fn a_stuck_helper_is_ended_and_its_jobs_fail() {
    let (listener, port) = listen().await;
    let mut config = impatient();
    config.env.push(port);
    let helper = start(config).await;
    let connection = timeout(PATIENCE, listener.accept()).await.unwrap().unwrap();

    let waiting = helper.job("wait", Value::Null);
    let asked = Instant::now();
    let stuck = helper.job("get-stuck", Value::Null);
    for job in [waiting, stuck] {
        let error = finish(job).await.unwrap_err();
        assert!(matches!(error, HelperError::Stuck), "{error:?}");
        assert_eq!(error.to_string(), "The graphics helper stopped answering.");
    }
    assert!(asked.elapsed() >= Duration::from_millis(1400));
    closed(connection.0).await;
    timeout(PATIENCE, helper.stopped()).await.unwrap();
    let later = ask(&helper, "echo", Value::Null).await;
    assert!(matches!(later, Err(HelperError::Stuck)), "{later:?}");
}

/// A cancel is no way out for a helper that is stuck: it does not hear it.
#[tokio::test]
async fn a_cancelled_job_of_a_stuck_helper_ends_too() {
    let helper = start(impatient()).await;
    let job = helper.job("get-stuck", Value::Null);
    job.cancel();
    let outcome = finish(job).await;
    assert!(matches!(outcome, Err(HelperError::Stuck)), "{outcome:?}");
}

/// A render can take many minutes without a word. The helper still answers pings.
#[tokio::test]
async fn a_long_job_is_not_taken_for_a_stuck_helper() {
    let helper = start(impatient()).await;
    let long = timeout(
        Duration::from_secs(4),
        helper.job("wait", Value::Null).finished(),
    );
    assert!(long.await.is_err(), "the job ended");
    let pings = ask(&helper, "pings-so-far", Value::Null).await.unwrap();
    assert!(pings.as_u64() >= Some(10), "{pings}");
}

#[tokio::test]
async fn a_helper_without_work_is_left_alone() {
    let helper = start(impatient()).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    // Asking this is work, so one ping may have come with it.
    let pings = ask(&helper, "pings-so-far", Value::Null).await.unwrap();
    assert!(pings.as_u64() <= Some(1), "{pings}");
}

/// Collects what is logged for the user's log file, from every test in this program.
struct Collected(std::sync::Mutex<Vec<String>>);

impl log::Log for Collected {
    fn enabled(&self, _: &log::Metadata) -> bool {
        true
    }

    fn log(&self, record: &log::Record) {
        if record.target() == "helper" {
            self.0.lock().unwrap().push(record.args().to_string());
        }
    }

    fn flush(&self) {}
}

static COLLECTED: Collected = Collected(std::sync::Mutex::new(Vec::new()));

/// What the helper prints can hold the user's own text, which the log file must not. So only
/// lines that the helper marks as its own are kept.
#[tokio::test]
async fn only_the_helpers_own_lines_are_logged() {
    log::set_logger(&COLLECTED).unwrap();
    log::set_max_level(log::LevelFilter::Trace);
    let helper = start(config("good.mjs")).await;
    let lines = [
        "[helper] first of these lines",
        "hyperframes: Graphic: secret two",
        "[FrameCapture] page unresponsive, secret stack",
        "Error: secret headline",
        "    at secret (secret.js:1:2)",
        // The helper marks what a page says line by line, so a page cannot begin a line itself.
        "hyperframes: a page says",
        "hyperframes: [helper] secret",
        " [helper] secret",
        "[helper]secret",
        "[helper] last of these lines, Zoë",
    ];
    ask(&helper, "log", json!(lines.join("\n"))).await.unwrap();

    let has_come = async {
        loop {
            let logged = COLLECTED.0.lock().unwrap().clone();
            let first = logged.iter().position(|line| line.contains("first of"));
            let last = logged.iter().position(|line| line.contains("last of"));
            if let (Some(first), Some(last)) = (first, last) {
                return logged[first..=last].to_vec();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    let logged = timeout(PATIENCE, has_come).await.unwrap();
    let mut expected = vec!["first of these lines".to_string()];
    for line in &lines[1..9] {
        let length = line.len();
        expected.push(format!(
            "(a line of {length} bytes that is not the helper's own)"
        ));
    }
    expected.push("last of these lines, Zoë".into());
    // The tests run side by side, and the helpers of others print too.
    let mut left = expected.iter().peekable();
    for line in &logged {
        left.next_if(|next| *next == line);
    }
    assert_eq!(left.next(), None, "{logged:#?}");
    let all = COLLECTED.0.lock().unwrap().join("\n");
    for word in ["secret", "hyperframes", "FrameCapture", "Error"] {
        assert!(!all.contains(word), "{all}");
    }
}

/// The app runs these on any thread. This fails to compile if that stops being possible.
#[tokio::test]
async fn futures_can_move_between_threads() {
    fn movable<T: Send>(future: T) -> T {
        future
    }
    let helper = movable(Helper::start(config("good.mjs"))).await.unwrap();
    movable(helper.request("echo", Value::Null)).await.unwrap();
    movable(helper.job("echo", Value::Null).finished())
        .await
        .unwrap();
    drop(movable(helper.stopped()));
    movable(helper.stop()).await;
}

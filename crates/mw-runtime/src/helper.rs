//! The Node helper process. The app owns all state, so a helper can be restarted at any time.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::pin::pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{Notify, mpsc, oneshot, watch};
use tokio::task::{JoinHandle, spawn_blocking};
use tokio::time::{sleep, timeout};

use crate::Job;
use crate::job::Waiting;
use crate::process_group::{Kind, ProcessGroup};
use crate::protocol::{
    CANCELLED, HelperInfo, Incoming, JobProgress, NOT_STOPPED, PROTOCOL_VERSION,
};

/// How long a helper has to exit after its input closes, before it is killed. A little longer
/// than the 6 seconds it gives its jobs to stop (`CANCEL_LIMIT_MS` in packages/helper).
const STOP_GRACE: Duration = Duration::from_secs(7);
/// How long to wait for a killed process to end before giving up on hearing that it has.
pub(crate) const KILL_GRACE: Duration = Duration::from_secs(2);
/// How long a helper whose input or output has stopped working has to exit by itself.
const EXIT_GRACE: Duration = Duration::from_secs(1);
/// How long to keep reading what a helper wrote after it has exited.
const DRAIN_GRACE: Duration = Duration::from_millis(500);
/// How often the time is looked at while a ping is not answered. A computer that was asleep
/// skips at most one of these steps, so waking up does not look like a stuck helper.
const PING_STEP: Duration = Duration::from_secs(1);
/// The target of log messages with whatever else the helper printed. They are for a developer's
/// screen, and must never be kept in a file.
pub const HELPER_OUTPUT: &str = "output of the helper";
/// How many lines of a program's log are kept to explain why it stopped.
const LOG_LINES: usize = 20;

/// What is needed to start the helper.
#[derive(Debug, Clone)]
pub struct HelperConfig {
    /// The Node program.
    pub node: PathBuf,
    /// The helper's script.
    pub script: PathBuf,
    /// Extra environment variables for the helper.
    pub env: Vec<(String, String)>,
    /// How long starting the helper and hearing its hello may take.
    pub start_timeout: Duration,
    /// How often a helper that has work is asked whether it still answers.
    pub ping_every: Duration,
    /// How long it may take to answer that before it counts as stuck and is ended.
    pub ping_limit: Duration,
}

impl HelperConfig {
    /// The usual settings for a helper. A virus scanner can keep a disk busy for 40 seconds, and
    /// that is no reason to give up a helper that is well.
    pub fn new(node: PathBuf, script: PathBuf) -> HelperConfig {
        HelperConfig {
            node,
            script,
            env: Vec::new(),
            start_timeout: Duration::from_secs(60),
            ping_every: Duration::from_secs(10),
            ping_limit: Duration::from_secs(60),
        }
    }
}

/// Why the helper could not do something. The messages are shown to users.
#[derive(Debug, Clone, thiserror::Error)]
pub enum HelperError {
    /// Holds what went wrong, with paths and what the system said. That is for the log.
    #[error(
        "The video engine could not be started. A file it needs is missing or cannot be used. \
         Installing MotionWright again should fix this."
    )]
    CannotStart(String),
    #[error("The video engine did not answer in time.")]
    TimedOut,
    /// `last_log` holds the last lines the helper logged, one per line.
    #[error("The video engine stopped unexpectedly.")]
    Stopped { code: Option<i32>, last_log: String },
    /// It has been ended, with all that it started.
    #[error("The graphics helper stopped answering.")]
    Stuck,
    #[error(
        "The video engine does not match this version of MotionWright (expected version \
         {expected}, found version {found}). Installing MotionWright again should fix this."
    )]
    WrongProtocol { expected: u32, found: u32 },
    #[error("The video engine reported a problem: {message}")]
    Remote { code: i64, message: String },
    /// The work has stopped.
    #[error("The job was cancelled.")]
    Cancelled,
    /// The work was told to stop, but had not when the helper gave up waiting for it. It may
    /// still be using its files.
    #[error("The job was cancelled, but it may still be running.")]
    NotStopped,
}

pub(crate) type Answer = Result<Value, HelperError>;

#[derive(Default)]
pub(crate) struct State {
    pub waiting: HashMap<u64, Waiting>,
    /// Set before the process is ended for being stuck.
    stuck: bool,
    /// Set once the process has ended. Every later request gets this error.
    pub ended: Option<HelperError>,
}

pub(crate) type Shared = Arc<Mutex<State>>;

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // Nothing here leaves data half-changed if a thread panics.
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Where work for a helper goes in.
#[derive(Clone)]
struct Line {
    next_id: Arc<AtomicU64>,
    state: Shared,
    /// Lines for the writer task. `None` closes the helper's input.
    input: mpsc::UnboundedSender<Option<Vec<u8>>>,
}

impl Line {
    fn job(&self, method: &str, params: Value) -> Job {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        Job::start(id, method, params, self.state.clone(), self.input.clone())
    }
}

/// It works once.
type KillSwitch = Mutex<Option<oneshot::Sender<()>>>;

fn kill(switch: &KillSwitch) {
    if let Some(kill) = lock(switch).take() {
        let _ = kill.send(());
    }
}

/// A running helper. Dropping it kills the process, and every program that it started.
pub struct Helper {
    info: HelperInfo,
    line: Line,
    ended: watch::Receiver<bool>,
    /// Sending on this, or dropping it, kills the process.
    kill: Arc<KillSwitch>,
}

impl Helper {
    /// Starts the helper and waits for it to say hello.
    pub async fn start(config: HelperConfig) -> Result<Helper, HelperError> {
        let limit = config.start_timeout;
        let (every, longest) = (config.ping_every, config.ping_limit);
        let helper = Helper::start_with(move || Helper::spawn(&config), limit).await?;
        let (line, ended) = (helper.line.clone(), helper.ended.clone());
        tokio::spawn(notice_stuck(
            line,
            ended,
            Arc::downgrade(&helper.kill),
            every,
            longest,
        ));
        Ok(helper)
    }

    async fn start_with(
        spawn: impl FnOnce() -> Result<Helper, HelperError> + Send + 'static,
        limit: Duration,
    ) -> Result<Helper, HelperError> {
        let started = Instant::now();
        // Starting a program can block for a long time, for example while antivirus
        // software examines it. If it finishes after we have stopped waiting, the `Helper`
        // it made is dropped unclaimed, which kills the process.
        let mut helper = timeout(limit, spawn_blocking(spawn))
            .await
            .map_err(|_| HelperError::TimedOut)?
            .map_err(|_| HelperError::CannotStart("Starting it failed.".into()))??;

        let left = limit.saturating_sub(started.elapsed());
        let hello = timeout(left, helper.hello())
            .await
            .unwrap_or(Err(HelperError::TimedOut));
        match hello {
            Ok(info) => {
                helper.info = info;
                Ok(helper)
            }
            Err(error) => {
                helper.kill().await;
                Err(error)
            }
        }
    }

    pub fn info(&self) -> &HelperInfo {
        &self.info
    }

    /// Asks the helper to do something and waits for the answer. There is no time limit;
    /// dropping the returned future cancels the job.
    pub async fn request(&self, method: &str, params: Value) -> Result<Value, HelperError> {
        self.job(method, params).finished().await
    }

    /// Asks the helper to do something that takes long, and gives back a hold on the work.
    pub fn job(&self, method: &str, params: Value) -> Job {
        self.line.job(method, params)
    }

    pub fn has_stopped(&self) -> bool {
        *self.ended.borrow()
    }

    /// Resolves when the process has ended.
    pub async fn stopped(&self) {
        // An error means the watching task is gone, and the process with it.
        let _ = self.ended.clone().wait_for(|ended| *ended).await;
    }

    /// Closes the helper's input, which asks it to exit, and kills it if it has not
    /// exited seven seconds later. Requests that others still make then fail.
    pub async fn stop(&self) {
        let _ = self.line.input.send(None);
        if timeout(STOP_GRACE, self.stopped()).await.is_err() {
            self.kill().await;
        }
    }

    async fn kill(&self) {
        kill(&self.kill);
        let _ = timeout(KILL_GRACE, self.stopped()).await;
    }

    async fn hello(&self) -> Result<HelperInfo, HelperError> {
        let params = json!({ "protocol": PROTOCOL_VERSION });
        let answer = self.request("helper/hello", params).await?;

        let unreadable =
            || HelperError::CannotStart("It gave an answer that could not be read.".into());
        // Checked first, because another version may answer with other fields.
        let found = answer["protocol"]
            .as_u64()
            .and_then(|found| u32::try_from(found).ok())
            .ok_or_else(unreadable)?;
        if found != PROTOCOL_VERSION {
            return Err(HelperError::WrongProtocol {
                expected: PROTOCOL_VERSION,
                found,
            });
        }
        serde_json::from_value(answer).map_err(|_| unreadable())
    }

    fn spawn(config: &HelperConfig) -> Result<Helper, HelperError> {
        let script = plain_path(&config.script);
        // Node would only report this as a long internal error.
        if !script.is_file() {
            return Err(HelperError::CannotStart(format!(
                "A file it needs is missing: {}",
                script.display()
            )));
        }

        let node = plain_path(&config.node);
        let mut command = Command::new(&node);
        command
            .arg(&script)
            .envs(config.env.iter().cloned())
            // Set for some other Node program, this could change how the helper runs or stop
            // it from starting.
            .env_remove("NODE_OPTIONS")
            .env("HYPERFRAMES_NO_TELEMETRY", "1")
            .env("DO_NOT_TRACK", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let (mut child, group) =
            ProcessGroup::spawn(Kind::Helper, &mut command).map_err(|error| {
                HelperError::CannotStart(format!(
                    "A program it needs could not be run: {} ({error})",
                    node.display()
                ))
            })?;
        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            return Err(HelperError::CannotStart(
                "It could not be connected to.".into(),
            ));
        };

        let state = Shared::default();
        let log = Arc::new(Mutex::new(VecDeque::new()));
        let (input, lines) = mpsc::unbounded_channel();
        let (kill, killed) = oneshot::channel();
        let (end, ended) = watch::channel(false);

        let broken = Arc::new(Notify::new());
        tokio::spawn(write_input(stdin, lines, broken.clone()));
        let answers = tokio::spawn(read_answers(stdout, state.clone(), broken.clone()));
        let logs = tokio::spawn(read_log(stderr, log.clone()));
        tokio::spawn(watch_process(
            (child, group),
            killed,
            broken,
            [answers, logs],
            state.clone(),
            log,
            end,
        ));

        Ok(Helper {
            info: HelperInfo::default(),
            line: Line {
                next_id: Arc::new(AtomicU64::new(1)),
                state,
                input,
            },
            ended,
            kill: Arc::new(Mutex::new(Some(kill))),
        })
    }
}

async fn write_input(
    mut stdin: impl AsyncWrite + Unpin,
    mut lines: mpsc::UnboundedReceiver<Option<Vec<u8>>>,
    broken: Arc<Notify>,
) {
    while let Some(Some(line)) = lines.recv().await {
        if stdin.write_all(&line).await.is_err() || stdin.flush().await.is_err() {
            broken.notify_one();
            break;
        }
    }
    // Dropping `stdin` here closes the helper's input.
}

/// Calls `each` with every line, without its ending, until the pipe closes.
async fn for_each_line(pipe: impl AsyncRead + Unpin, mut each: impl FnMut(&[u8])) {
    let mut reader = BufReader::new(pipe);
    let mut line = Vec::new();
    while reader
        .read_until(b'\n', &mut line)
        .await
        .is_ok_and(|read| read > 0)
    {
        each(line.trim_ascii_end());
        line.clear();
    }
}

async fn read_answers(stdout: impl AsyncRead + Unpin, state: Shared, broken: Arc<Notify>) {
    for_each_line(stdout, |line| {
        // Anything that is neither progress nor an answer is stray output, and is ignored.
        let Ok(message) = serde_json::from_slice::<Incoming>(line) else {
            return;
        };
        if message.method.as_deref() == Some("job/progress") {
            if let Ok(told) = serde_json::from_value::<JobProgress>(message.params)
                && let Some(waiting) = lock(&state).waiting.get(&told.request_id)
            {
                waiting.tell(told.progress);
            }
            return;
        }
        let (Some(id), None) = (message.id, message.method) else {
            return;
        };
        let Some(waiting) = lock(&state).waiting.remove(&id) else {
            return;
        };
        let answer = match message.error {
            None => Ok(message.result),
            Some(error) if error.code == CANCELLED => Err(HelperError::Cancelled),
            Some(error) if error.code == NOT_STOPPED => Err(HelperError::NotStopped),
            Some(error) => Err(HelperError::Remote {
                code: error.code,
                message: error.message,
            }),
        };
        waiting.answer(answer);
    })
    .await;
    // No more answers can arrive.
    broken.notify_one();
}

async fn read_log(stderr: impl AsyncRead + Unpin, log: Arc<Mutex<VecDeque<String>>>) {
    for_each_line(stderr, |line| {
        keep_line(&mut lock(&log), line);
        pass_on(&String::from_utf8_lossy(line));
    })
    .await;
}

/// How a line begins that the helper itself has written.
const OWN_LINE: &str = "[helper] ";

/// Passes a line on to the app's log. Under the name `helper` go only words that are the helper's
/// own. The others can hold the user's text, such as a headline that a graphic printed or that an
/// error quotes, and the log file must not hold any. They go under `HELPER_OUTPUT`.
fn pass_on(line: &str) {
    if let Some(own) = line.strip_prefix(OWN_LINE) {
        log::info!(target: "helper", "{own}");
    } else {
        let length = line.len();
        log::info!(target: "helper", "(a line of {length} bytes that is not the helper's own)");
        log::info!(target: HELPER_OUTPUT, "{line}");
    }
}

/// Adds a line to a log that keeps only the last few.
pub(crate) fn keep_line(log: &mut VecDeque<String>, line: &[u8]) {
    if log.len() == LOG_LINES {
        log.pop_front();
    }
    log.push_back(String::from_utf8_lossy(line).into_owned());
}

/// Pings the helper while it has work, and has it ended if it does not answer in time. A helper
/// that does nothing is left alone, so that the computer can rest.
async fn notice_stuck(
    line: Line,
    mut ended: watch::Receiver<bool>,
    // Weak, because dropping the helper has to drop the switch.
    switch: Weak<KillSwitch>,
    every: Duration,
    longest: Duration,
) {
    let watching = async {
        loop {
            sleep(every).await;
            if lock(&line.state).waiting.is_empty() {
                continue;
            }
            let mut answer = pin!(line.job("helper/ping", Value::Null).finished());
            let mut waited = Duration::ZERO;
            // Any answer will do, also a refusal.
            while timeout(PING_STEP.min(longest), &mut answer).await.is_err() {
                waited += PING_STEP.min(longest);
                if waited >= longest {
                    lock(&line.state).stuck = true;
                    if let Some(switch) = switch.upgrade() {
                        kill(&switch);
                    }
                    return;
                }
            }
        }
    };
    tokio::select! {
        _ = ended.wait_for(|ended| *ended) => {}
        () = watching => {}
    }
}

/// Waits for the process to end, ending it if asked to or if it can no longer be talked to,
/// then fails every request still waiting.
async fn watch_process(
    (mut child, group): (Child, ProcessGroup),
    killed: oneshot::Receiver<()>,
    broken: Arc<Notify>,
    readers: [JoinHandle<()>; 2],
    state: Shared,
    log: Arc<Mutex<VecDeque<String>>>,
    end: watch::Sender<bool>,
) {
    // A helper that is exiting closes its pipes first, so it is given a moment.
    let unusable = async {
        broken.notified().await;
        sleep(EXIT_GRACE).await;
    };
    let exited = tokio::select! {
        status = child.wait() => Some(status),
        _ = killed => None,
        _ = unusable => None,
    };
    let status = match exited {
        Some(status) => status,
        None => {
            group.end();
            child.wait().await
        }
    };
    // What it started, such as Chrome, would otherwise stay, and keep its output open.
    group.end();

    // Deliver what the helper wrote before it ended.
    for mut reader in readers {
        if timeout(DRAIN_GRACE, &mut reader).await.is_err() {
            reader.abort();
        }
    }

    let mut state = lock(&state);
    let error = if state.stuck {
        HelperError::Stuck
    } else {
        HelperError::Stopped {
            code: status.ok().and_then(|status| status.code()),
            last_log: Vec::from_iter(lock(&log).iter().cloned()).join("\n"),
        }
    };
    for (_, waiting) in state.waiting.drain() {
        waiting.answer(Err(error.clone()));
    }
    state.ended = Some(error);
    drop(state);
    let _ = end.send(true);
}

/// The same path in its usual form. Node cannot run a script given in Windows' long form (`\\?\C:\...`), which is how
/// Windows and Tauri sometimes report where the app is installed.
pub fn plain_path(path: &Path) -> PathBuf {
    if let Some(long) = path.to_str().and_then(|text| text.strip_prefix(r"\\?\")) {
        if let Some(share) = long.strip_prefix(r"UNC\") {
            return PathBuf::from(format!(r"\\{share}"));
        }
        if long.as_bytes().get(1) == Some(&b':') {
            return PathBuf::from(long);
        }
    }
    path.to_path_buf()
}

#[cfg(test)]
mod tests {
    use super::*;

    const PATIENCE: Duration = Duration::from_secs(30);

    /// A real helper that never answers.
    fn silent() -> Helper {
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/silent.mjs");
        Helper::spawn(&HelperConfig {
            // The port is never listened on, which the fixture does not mind.
            env: vec![("PORT".into(), "9".into())],
            ..HelperConfig::new("node".into(), script)
        })
        .expect("node should run")
    }

    #[tokio::test]
    async fn a_slow_spawn_times_out_and_is_still_killed() {
        let (release, released) = std::sync::mpsc::channel::<()>();
        let (made, late) = oneshot::channel();
        let spawn = move || {
            // Stands for a program that takes a long time to start.
            let _ = released.recv_timeout(PATIENCE);
            let helper = silent();
            let _ = made.send(helper.ended.clone());
            Ok(helper)
        };

        let started = Instant::now();
        let result = Helper::start_with(spawn, Duration::from_millis(100)).await;
        assert!(matches!(result, Err(HelperError::TimedOut)));
        assert!(started.elapsed() < PATIENCE, "the spawn was waited for");

        release.send(()).unwrap();
        let mut ended = timeout(PATIENCE, late).await.unwrap().unwrap();
        timeout(PATIENCE, ended.wait_for(|ended| *ended))
            .await
            .expect("the late process is still running")
            .unwrap();
    }

    #[tokio::test]
    async fn output_that_stops_is_noticed() {
        let broken = Arc::new(Notify::new());
        read_answers(tokio::io::empty(), Shared::default(), broken.clone()).await;
        timeout(PATIENCE, broken.notified()).await.unwrap();
    }

    #[tokio::test]
    async fn input_that_cannot_be_written_is_noticed() {
        let (stdin, far_end) = tokio::io::duplex(8);
        drop(far_end);
        let (input, lines) = mpsc::unbounded_channel();
        input.send(Some(b"a line\n".to_vec())).unwrap();
        let broken = Arc::new(Notify::new());
        timeout(PATIENCE, write_input(stdin, lines, broken.clone()))
            .await
            .unwrap();
        timeout(PATIENCE, broken.notified()).await.unwrap();
    }

    #[test]
    fn long_form_drive_paths_are_made_plain() {
        let plain = |text| plain_path(Path::new(text));
        assert_eq!(
            plain(r"\\?\C:\Users\Zoë Smith\helper.mjs"),
            Path::new(r"C:\Users\Zoë Smith\helper.mjs")
        );
        assert_eq!(
            plain(r"\\?\UNC\server\share\Zoë Smith\helper.mjs"),
            Path::new(r"\\server\share\Zoë Smith\helper.mjs")
        );
        // Ordinary paths, and long forms with no plain spelling, are left alone.
        for text in [
            r"\\?\Volume{1}\a",
            r"\\server\share\a",
            r"C:\a",
            "/usr/bin/node",
            "node",
        ] {
            assert_eq!(plain(text), Path::new(text));
        }
    }
}

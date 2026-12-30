//! Closing the app. The window first hands over what it still holds back. Then the project is
//! saved, and the user decides what happens if it cannot be.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError, mpsc};
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Manager, RunEvent, State, WindowEvent, Wry};
use tauri_specta::Event;

use super::project::CurrentProject;

/// How long the window has to answer after the user has tried to close it a second time.
const PATIENCE: Duration = Duration::from_secs(15);

/// How long the window has to say that it is ready to close.
const ANSWER_TIME: Duration = Duration::from_secs(3);

/// The user closes the app while a project is open, and nothing is saved yet. The window sends the
/// changes that it still holds back, and then calls `ready_to_close`.
#[derive(Debug, Clone, Serialize, Deserialize, Type, Event)]
pub struct Closing {
    /// For `ready_to_close`. No other `Closing` has the same number while the app runs.
    pub attempt: u32,
}

/// The user wants to close the app, but the project cannot be saved, or the window is not ready, for
/// example because an export is under way. The window stays. It calls `quit_blocked_shown` at once,
/// and asks the user what to do.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type, Event)]
#[serde(rename_all = "camelCase")]
pub struct QuitBlocked {
    /// Written for the user.
    pub reason: String,
    /// The only reason is that the project is still being saved. The app ends once that has
    /// worked, so the window may not offer to go on working.
    pub still_saving: bool,
}

impl QuitBlocked {
    fn still_saving() -> Self {
        Self {
            reason: "The project is still being saved.".into(),
            still_saving: true,
        }
    }
}

/// What closing the app needs from the rest of it.
trait Ending: Clone + Send + 'static {
    fn is_open(&self) -> bool;
    /// Tells the window that the app is about to save and close.
    fn ask_window(&self, attempt: u32);
    /// Saves and closes the project. This can take long.
    fn close(&self) -> Result<(), String>;
    fn blocked(&self, why: QuitBlocked);
    /// Ends the app, without waiting for it.
    fn end(&self);
}

impl Ending for AppHandle {
    fn is_open(&self) -> bool {
        self.state::<Arc<CurrentProject>>().get().is_ok()
    }

    fn ask_window(&self, attempt: u32) {
        // This fails only when the window is gone. Then the app goes on without its answer.
        let _ = Closing { attempt }.emit(self);
    }

    fn close(&self) -> Result<(), String> {
        self.state::<Arc<CurrentProject>>().close()
    }

    fn blocked(&self, why: QuitBlocked) {
        // This fails only when the window is gone. Then nobody answers, and the app ends.
        let _ = why.emit(self);
    }

    fn end(&self) {
        self.exit(0);
    }
}

/// How the closing of the app goes. In the app's state it is an `Arc<Quit>`.
pub struct Quit {
    patience: Duration,
    answer_time: Duration,
    progress: Mutex<Progress>,
    /// Held while the window is told why it may not close, so that the real reason comes last.
    /// The thread that draws the window never takes it.
    telling: Mutex<()>,
}

/// What the window says when it was asked: nothing, or why it is not ready to close.
type Answer = Option<String>;

#[derive(Default)]
struct Progress {
    /// The window is asked, or the project is being saved and closed, at this moment.
    is_closing: bool,
    /// How often the window has been asked. This is also the number of the last time.
    asked: u32,
    /// Takes the window's answer to the last time it was asked, while the app waits for it.
    waiting: Option<mpsc::Sender<Answer>>,
    /// The app is about to end, whatever is not saved.
    is_ending: bool,
    /// How often the user has tried to close the app since the window last answered.
    attempts: u32,
    /// How often the window has answered.
    answers: u64,
}

impl Quit {
    fn new(patience: Duration, answer_time: Duration) -> Arc<Self> {
        Arc::new(Self {
            patience,
            answer_time,
            progress: Mutex::default(),
            telling: Mutex::default(),
        })
    }

    fn progress(&self) -> MutexGuard<'_, Progress> {
        self.progress.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn telling(&self) -> MutexGuard<'_, ()> {
        self.telling.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The user closes the window. The answer says whether it may close now. If not, the app
    /// ends by itself once the window is ready and the project is saved, or the window hears why
    /// it cannot.
    fn asked(self: &Arc<Self>, app: &impl Ending) -> bool {
        let mut progress = self.progress();
        if progress.is_ending || !app.is_open() {
            return true;
        }
        progress.attempts += 1;
        if progress.attempts == 2 {
            let (quit, app, answers) = (self.clone(), app.clone(), progress.answers);
            thread::spawn(move || {
                thread::sleep(quit.patience);
                if quit.progress().answers == answers {
                    quit.end(&app);
                }
            });
        }
        let was_closing = std::mem::replace(&mut progress.is_closing, true);
        drop(progress);

        // This is the thread that draws the window, so it may not wait for anything.
        let (quit, app) = (self.clone(), app.clone());
        thread::spawn(move || {
            if was_closing {
                let _telling = quit.telling();
                // If the first attempt has failed meanwhile, the window hears why, and not this.
                if quit.progress().is_closing {
                    app.blocked(QuitBlocked::still_saving());
                }
                return;
            }
            let problem = quit.ask_window(&app);
            if quit.progress().is_ending {
                return;
            }
            let closed = problem.map_or_else(|| app.close(), Err);
            let _telling = quit.telling();
            quit.progress().is_closing = false;
            match closed {
                Ok(()) => quit.end(&app),
                Err(reason) if !quit.progress().is_ending => app.blocked(QuitBlocked {
                    reason,
                    still_saving: false,
                }),
                Err(_) => {}
            }
        });
        false
    }

    /// Waits until the window is ready to close, or for as long as it may take. The answer is
    /// what keeps it from closing, if anything does.
    fn ask_window(&self, app: &impl Ending) -> Answer {
        let (tell, told) = mpsc::channel();
        let attempt = {
            let mut progress = self.progress();
            progress.asked += 1;
            progress.waiting = Some(tell);
            progress.asked
        };
        app.ask_window(attempt);
        let answer = told.recv_timeout(self.answer_time);
        self.progress().waiting = None;
        // One that came between these two lines counts too.
        answer.or_else(|_| told.try_recv()).unwrap_or_default()
    }

    /// The window has answered. Nobody may be waiting for it any more, or only for the answer to
    /// a later attempt. The first answer to each counts.
    fn ready(&self, attempt: u32, problem: Answer) {
        let mut progress = self.progress();
        if progress.asked == attempt
            && let Some(waiting) = progress.waiting.take()
        {
            let _ = waiting.send(problem);
        }
    }

    /// The window shows the question, so the user can decide in their own time.
    fn answered(&self) {
        let mut progress = self.progress();
        progress.attempts = 0;
        progress.answers += 1;
    }

    /// Ends the app without saving. What is not saved is in the journal, as after a crash. So
    /// this waits for nothing, also not for a save that hangs.
    fn end(&self, app: &impl Ending) {
        let is_ending = std::mem::replace(&mut self.progress().is_ending, true);
        if !is_ending {
            app.end();
        }
    }

    /// The app ends now, whoever asked for it. If the project is still open, it is saved.
    fn exiting(&self, app: &AppHandle) {
        if self.progress().is_ending {
            return;
        }
        let (done, closed) = mpsc::channel();
        let app = app.clone();
        thread::spawn(move || {
            // What cannot be saved now is in the journal, and why is in the log.
            let _ = app.close();
            let _ = done.send(());
        });
        // A disk that does not answer must not keep the app running without a window.
        let _ = closed.recv_timeout(self.patience);
    }
}

pub fn prepare(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    let quit = Quit::new(PATIENCE, ANSWER_TIME);
    builder.manage(quit.clone()).plugin(
        tauri::plugin::Builder::<Wry>::new("quit")
            .on_event(move |app, event| match event {
                RunEvent::WindowEvent {
                    label,
                    event: WindowEvent::CloseRequested { api, .. },
                    ..
                } if label == "main" => {
                    if !quit.asked(app) {
                        api.prevent_close();
                    }
                }
                RunEvent::Exit => quit.exiting(app),
                _ => {}
            })
            .build(),
    )
}

/// Ends the app. What is not saved comes back when the project is opened again, as after a
/// crash. If the project has been closed, nothing is left behind.
#[tauri::command]
pub async fn quit_without_saving(app: AppHandle, quit: State<'_, Arc<Quit>>) -> Result<(), String> {
    quit.end(&app);
    Ok(())
}

/// The window has shown what `QuitBlocked` says. Until it does, the app takes the window for
/// broken, and ends 15 seconds after the user has tried to close it a second time.
#[tauri::command]
pub async fn quit_blocked_shown(quit: State<'_, Arc<Quit>>) -> Result<(), String> {
    quit.answered();
    Ok(())
}

/// The window has sent every change that it held back, and the app may save and close. With a
/// problem, written for the user, nothing is saved, closed or cancelled, and `QuitBlocked` comes
/// with it. `attempt` is the number in the `Closing` that this answers. It counts once for each,
/// and only for 3 seconds: then the app goes on without it.
#[tauri::command]
pub async fn ready_to_close(
    attempt: u32,
    problem: Option<String>,
    quit: State<'_, Arc<Quit>>,
) -> Result<(), String> {
    quit.ready(attempt, problem);
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::{Receiver, Sender, channel};

    use super::*;

    const REASON: &str = "The disk is full.";
    /// Longer than anything here takes, unless it waits for something.
    const LONG: Duration = Duration::from_secs(20);

    #[derive(Debug, PartialEq)]
    enum Did {
        Ask(u32),
        Close,
        Block(QuitBlocked),
        End,
    }

    /// What the window hears with a real reason.
    impl From<&str> for QuitBlocked {
        fn from(reason: &str) -> Self {
            Self {
                reason: reason.into(),
                still_saving: false,
            }
        }
    }

    /// An app that writes down what it is told to do. Closing waits for an answer from the test.
    #[derive(Clone)]
    struct TestApp {
        is_open: Arc<AtomicBool>,
        did: Sender<Did>,
        closed: Arc<Mutex<Receiver<Result<(), String>>>>,
        /// While a test holds it, telling the window that the project is being saved takes long.
        still_saving: Arc<Mutex<()>>,
    }

    impl Ending for TestApp {
        fn is_open(&self) -> bool {
            self.is_open.load(Ordering::SeqCst)
        }

        fn ask_window(&self, attempt: u32) {
            let _ = self.did.send(Did::Ask(attempt));
        }

        fn close(&self) -> Result<(), String> {
            let _ = self.did.send(Did::Close);
            let closed = self.closed.lock().unwrap().recv();
            closed.unwrap_or_else(|_| Err("The test is over.".into()))
        }

        fn blocked(&self, why: QuitBlocked) {
            let _held = why.still_saving.then(|| self.still_saving.lock().unwrap());
            let _ = self.did.send(Did::Block(why));
        }

        fn end(&self) {
            let _ = self.did.send(Did::End);
        }
    }

    struct Test {
        quit: Arc<Quit>,
        app: TestApp,
        did: Receiver<Did>,
        close: Sender<Result<(), String>>,
    }

    fn start(patience: Duration) -> Test {
        start_with(patience, LONG)
    }

    fn start_with(patience: Duration, answer_time: Duration) -> Test {
        let (tell, did) = channel();
        let (close, closed) = channel();
        let app = TestApp {
            is_open: Arc::new(AtomicBool::new(true)),
            did: tell,
            closed: Arc::new(Mutex::new(closed)),
            still_saving: Arc::default(),
        };
        let quit = Quit::new(patience, answer_time);
        Test {
            quit,
            app,
            did,
            close,
        }
    }

    impl Test {
        fn ask(&self) -> bool {
            self.quit.asked(&self.app)
        }

        fn next(&self) -> Did {
            self.did.recv_timeout(LONG).unwrap()
        }

        /// A try to close the app. The answer is the number that the window gets.
        fn try_to_close(&self) -> u32 {
            assert!(!self.ask());
            match self.next() {
                Did::Ask(attempt) => attempt,
                other => panic!("{other:?}"),
            }
        }

        /// A try to close the app for which the window is ready.
        fn ask_a_ready_window(&self) {
            let attempt = self.try_to_close();
            self.quit.ready(attempt, None);
            assert_eq!(self.next(), Did::Close);
        }

        /// A try to close the app that fails.
        fn fail(&self) {
            self.ask_a_ready_window();
            self.close.send(Err(REASON.into())).unwrap();
            assert_eq!(self.next(), Did::Block(REASON.into()));
        }

        fn does_nothing_for(&self, time: Duration) {
            assert_eq!(self.did.recv_timeout(time).ok(), None);
        }
    }

    #[test]
    fn without_a_project_the_window_closes_at_once() {
        let test = start(LONG);
        test.app.is_open.store(false, Ordering::SeqCst);
        assert!(test.ask());
        test.does_nothing_for(Duration::from_millis(50));
    }

    #[test]
    fn the_app_ends_once_the_project_is_saved() {
        let test = start(LONG);
        test.ask_a_ready_window();
        test.does_nothing_for(Duration::from_millis(50));
        test.close.send(Ok(())).unwrap();
        assert_eq!(test.next(), Did::End);
        // Nothing stands in its way any more.
        assert!(test.ask());
    }

    #[test]
    fn a_project_that_cannot_be_saved_keeps_the_window_open() {
        let test = start(Duration::from_millis(100));
        test.fail();
        // One try alone never ends the app.
        test.does_nothing_for(Duration::from_millis(400));
        test.quit.end(&test.app);
        assert_eq!(test.next(), Did::End);
        assert!(test.ask());
    }

    #[test]
    fn a_window_that_does_not_answer_keeps_nobody_in() {
        let test = start(Duration::from_millis(300));
        test.fail();
        test.fail();
        assert_eq!(test.next(), Did::End);
        test.does_nothing_for(Duration::from_millis(500));
    }

    #[test]
    fn a_window_that_answers_gives_the_user_all_the_time() {
        let test = start(Duration::from_secs(1));
        test.fail();
        test.fail();
        test.quit.answered();
        test.does_nothing_for(Duration::from_millis(1500));
        // From here it counts anew.
        test.fail();
        test.does_nothing_for(Duration::from_millis(1500));
        test.fail();
        assert_eq!(test.next(), Did::End);
    }

    #[test]
    fn a_save_that_hangs_keeps_nobody_in() {
        let test = start(Duration::from_millis(300));
        test.ask_a_ready_window();
        // The save is not started twice, but the user hears why nothing happens.
        assert!(!test.ask());
        assert_eq!(test.next(), Did::Block(QuitBlocked::still_saving()));
        assert_eq!(test.next(), Did::End);
        // Its end changes nothing any more.
        test.close.send(Err(REASON.into())).unwrap();
        test.does_nothing_for(Duration::from_millis(100));
    }

    #[test]
    fn nothing_is_saved_before_the_window_is_ready() {
        let test = start(LONG);
        let attempt = test.try_to_close();
        test.does_nothing_for(Duration::from_millis(200));
        test.quit.ready(attempt, None);
        assert_eq!(test.next(), Did::Close);
    }

    /// The window tells the two apart by the field, so no sentence may stand for it.
    #[test]
    fn only_a_save_under_way_is_told_as_one() {
        let test = start(LONG);
        let attempt = test.try_to_close();
        assert!(!test.ask());
        let Did::Block(told) = test.next() else {
            panic!("the window has to hear why nothing happens");
        };
        assert!(told.still_saving);
        test.quit.ready(attempt, Some(told.reason.clone()));
        let real = QuitBlocked::from(&*told.reason);
        assert_eq!(test.next(), Did::Block(real));
    }

    #[test]
    fn a_problem_in_the_window_keeps_the_app_open_and_saves_nothing() {
        let test = start(LONG);
        for _ in 0..2 {
            let attempt = test.try_to_close();
            test.quit
                .ready(attempt, Some("The words are too long.".into()));
            let reason = "The words are too long.";
            assert_eq!(test.next(), Did::Block(reason.into()));
            test.quit.answered();
        }
        // The next try goes its usual way.
        test.ask_a_ready_window();
        test.close.send(Ok(())).unwrap();
        assert_eq!(test.next(), Did::End);
    }

    #[test]
    fn the_app_goes_on_without_a_window_that_says_nothing() {
        let test = start_with(LONG, Duration::from_millis(100));
        let attempt = test.try_to_close();
        assert_eq!(test.next(), Did::Close);
        // Its answer comes too late to change anything.
        test.quit
            .ready(attempt, Some("The words are too long.".into()));
        test.quit.ready(attempt, None);
        test.does_nothing_for(Duration::from_millis(200));
        test.close.send(Ok(())).unwrap();
        assert_eq!(test.next(), Did::End);
    }

    #[test]
    fn only_the_first_answer_counts() {
        let test = start(LONG);
        let attempt = test.try_to_close();
        test.quit.ready(attempt, None);
        test.quit
            .ready(attempt, Some("The words are too long.".into()));
        assert_eq!(test.next(), Did::Close);
        test.does_nothing_for(Duration::from_millis(100));
        test.close.send(Err(REASON.into())).unwrap();
        assert_eq!(test.next(), Did::Block(REASON.into()));
    }

    #[test]
    fn an_answer_that_nobody_asked_for_is_not_kept() {
        let test = start(LONG);
        test.quit.ready(0, None);
        test.quit.ready(1, Some("The words are too long.".into()));
        test.does_nothing_for(Duration::from_millis(100));
        // The window is still asked, and waited for.
        let attempt = test.try_to_close();
        test.does_nothing_for(Duration::from_millis(100));
        test.quit.ready(attempt, None);
        assert_eq!(test.next(), Did::Close);
    }

    #[test]
    fn a_second_try_while_the_window_is_asked_does_not_ask_it_again() {
        let test = start(LONG);
        let attempt = test.try_to_close();
        assert!(!test.ask());
        // As while it is being saved: the window can say that the user will wait.
        assert_eq!(test.next(), Did::Block(QuitBlocked::still_saving()));
        test.quit.answered();
        test.quit.ready(attempt, None);
        assert_eq!(test.next(), Did::Close);
        test.close.send(Ok(())).unwrap();
        assert_eq!(test.next(), Did::End);
        test.does_nothing_for(Duration::from_millis(100));
    }

    #[test]
    fn a_stuck_window_and_a_save_that_hangs_keep_nobody_in() {
        let test = start_with(Duration::from_millis(500), Duration::from_millis(100));
        test.try_to_close();
        assert!(!test.ask());
        let mut next = [test.next(), test.next()];
        // The save begins by itself, before or after the user hears of it.
        next.sort_by_key(|did| *did != Did::Close);
        assert_eq!(next, [Did::Close, Did::Block(QuitBlocked::still_saving())]);
        assert_eq!(test.next(), Did::End);
    }

    #[test]
    fn a_late_answer_is_not_taken_for_the_next_one() {
        let test = start_with(LONG, Duration::from_millis(500));
        let first = test.try_to_close();
        // No answer, and the save fails. The user tries again.
        assert_eq!(test.next(), Did::Close);
        test.close.send(Err(REASON.into())).unwrap();
        assert_eq!(test.next(), Did::Block(REASON.into()));
        test.quit.answered();
        let second = test.try_to_close();
        assert_ne!(first, second);
        test.quit.ready(first, None);
        let reason = "A change was refused.";
        test.quit.ready(second, Some(reason.into()));
        assert_eq!(test.next(), Did::Block(reason.into()));
        test.does_nothing_for(Duration::from_millis(700));
    }

    #[test]
    fn the_real_reason_comes_after_that_of_a_second_try() {
        let test = start(LONG);
        let attempt = test.try_to_close();
        let held = test.app.still_saving.lock().unwrap();
        assert!(!test.ask());
        // The second try is about to tell the window something when the first one fails.
        thread::sleep(Duration::from_millis(100));
        test.quit.ready(attempt, Some(REASON.into()));
        test.does_nothing_for(Duration::from_millis(200));
        drop(held);
        assert_eq!(test.next(), Did::Block(QuitBlocked::still_saving()));
        assert_eq!(test.next(), Did::Block(REASON.into()));
        test.does_nothing_for(Duration::from_millis(100));
    }

    #[test]
    fn nothing_is_saved_once_the_user_has_given_up_the_changes() {
        let test = start(LONG);
        let attempt = test.try_to_close();
        test.quit.end(&test.app);
        assert_eq!(test.next(), Did::End);
        test.quit.ready(attempt, None);
        test.does_nothing_for(Duration::from_millis(200));
    }
}

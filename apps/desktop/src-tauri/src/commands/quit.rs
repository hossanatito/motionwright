//! Closing the app. The project is saved first, and the user decides what happens if it cannot
//! be.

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

/// The user wants to close the app, but the project cannot be saved. The window stays. It calls
/// `quit_blocked_shown` at once, and asks the user what to do.
#[derive(Debug, Clone, Serialize, Deserialize, Type, Event)]
pub struct QuitBlocked {
    /// Written for the user.
    pub reason: String,
}

/// What closing the app needs from the rest of it.
trait Ending: Clone + Send + 'static {
    fn is_open(&self) -> bool;
    /// Saves and closes the project. This can take long.
    fn close(&self) -> Result<(), String>;
    fn blocked(&self, reason: String);
    /// Ends the app, without waiting for it.
    fn end(&self);
}

impl Ending for AppHandle {
    fn is_open(&self) -> bool {
        self.state::<Arc<CurrentProject>>().get().is_ok()
    }

    fn close(&self) -> Result<(), String> {
        self.state::<Arc<CurrentProject>>().close()
    }

    fn blocked(&self, reason: String) {
        // This fails only when the window is gone. Then nobody answers, and the app ends.
        let _ = QuitBlocked { reason }.emit(self);
    }

    fn end(&self) {
        self.exit(0);
    }
}

/// How the closing of the app goes. In the app's state it is an `Arc<Quit>`.
pub struct Quit {
    patience: Duration,
    progress: Mutex<Progress>,
}

#[derive(Default)]
struct Progress {
    /// The project is being saved and closed at this moment.
    is_closing: bool,
    /// The app is about to end, whatever is not saved.
    is_ending: bool,
    /// How often the user has tried to close the app since the window last answered.
    attempts: u32,
    /// How often the window has answered.
    answers: u64,
}

impl Quit {
    fn new(patience: Duration) -> Arc<Self> {
        let progress = Mutex::default();
        Arc::new(Self { patience, progress })
    }

    fn progress(&self) -> MutexGuard<'_, Progress> {
        self.progress.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The user closes the window. The answer says whether it may close now. If not, the app
    /// ends by itself once the project is saved, or the window hears why it cannot.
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
                app.blocked("The project is still being saved.".into());
                return;
            }
            let closed = app.close();
            quit.progress().is_closing = false;
            match closed {
                Ok(()) => quit.end(&app),
                Err(reason) if !quit.progress().is_ending => app.blocked(reason),
                Err(_) => {}
            }
        });
        false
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
    let quit = Quit::new(PATIENCE);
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
        Close,
        Block(String),
        End,
    }

    /// An app that writes down what it is told to do. Closing waits for an answer from the test.
    #[derive(Clone)]
    struct TestApp {
        is_open: Arc<AtomicBool>,
        did: Sender<Did>,
        closed: Arc<Mutex<Receiver<Result<(), String>>>>,
    }

    impl Ending for TestApp {
        fn is_open(&self) -> bool {
            self.is_open.load(Ordering::SeqCst)
        }

        fn close(&self) -> Result<(), String> {
            let _ = self.did.send(Did::Close);
            let closed = self.closed.lock().unwrap().recv();
            closed.unwrap_or_else(|_| Err("The test is over.".into()))
        }

        fn blocked(&self, reason: String) {
            let _ = self.did.send(Did::Block(reason));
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
        let (tell, did) = channel();
        let (close, closed) = channel();
        let app = TestApp {
            is_open: Arc::new(AtomicBool::new(true)),
            did: tell,
            closed: Arc::new(Mutex::new(closed)),
        };
        let quit = Quit::new(patience);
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

        /// A try to close the app that fails.
        fn fail(&self) {
            assert!(!self.ask());
            assert_eq!(self.next(), Did::Close);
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
        assert!(!test.ask());
        assert_eq!(test.next(), Did::Close);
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
        assert!(!test.ask());
        assert_eq!(test.next(), Did::Close);
        // The save is not started twice, but the user hears why nothing happens.
        assert!(!test.ask());
        let reason = "The project is still being saved.";
        assert_eq!(test.next(), Did::Block(reason.into()));
        assert_eq!(test.next(), Did::End);
        // Its end changes nothing any more.
        test.close.send(Err(REASON.into())).unwrap();
        test.does_nothing_for(Duration::from_millis(100));
    }
}

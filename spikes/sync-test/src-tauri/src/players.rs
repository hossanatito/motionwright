//! What the browser of a window says of its video players, and how that browser was started.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::sync::{Mutex, PoisonError};

use serde::Serialize;
#[cfg(not(windows))]
use tauri::WebviewWindow;

/// The browser's argument for decoding video without the graphics chip.
pub const SOFTWARE_DECODING: &str = "--disable-accelerated-video-decode";

/// An event of the "Media" part of the DevTools protocol. The page makes sense of it.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct PlayerEvent {
    event: &'static str,
    data: String,
}

/// By the name of the window. A window has an entry from when it is first listened to.
#[derive(Default)]
pub struct Players(Mutex<HashMap<String, Vec<PlayerEvent>>>);

impl Players {
    fn with<T>(&self, act: impl FnOnce(&mut HashMap<String, Vec<PlayerEvent>>) -> T) -> T {
        act(&mut self.0.lock().unwrap_or_else(PoisonError::into_inner))
    }

    pub fn events(&self, window: &str) -> Vec<PlayerEvent> {
        self.with(|windows| windows.get(window).cloned().unwrap_or_default())
    }

    /// Forgets what was said before. Whether the window is listened to for the first time.
    #[cfg_attr(not(windows), allow(dead_code))]
    fn begin(&self, window: &str) -> bool {
        self.with(|windows| windows.insert(window.to_owned(), Vec::new()).is_none())
    }

    #[cfg_attr(not(windows), allow(dead_code))]
    fn add(&self, window: &str, event: &'static str, data: String) {
        self.with(|windows| {
            if let Some(events) = windows.get_mut(window) {
                events.push(PlayerEvent { event, data });
            }
        });
    }
}

/// Whether a program was started with the argument for software decoding, or nothing when its
/// arguments could not be read. They hold paths of the user, so they go no further than this.
#[cfg_attr(not(windows), allow(dead_code))]
fn asks_for_software(arguments: &[impl AsRef<OsStr>]) -> Option<bool> {
    let mut arguments = arguments.iter().map(AsRef::as_ref).peekable();
    arguments.peek()?;
    Some(arguments.any(|argument| argument == SOFTWARE_DECODING))
}

#[cfg(not(windows))]
pub fn watch(_window: &WebviewWindow) -> Result<(), String> {
    Err("this is only possible on Windows.".into())
}

#[cfg(not(windows))]
pub fn software_argument(_window: &WebviewWindow) -> Option<bool> {
    None
}

#[cfg(windows)]
pub use on_windows::{software_argument, watch};

#[cfg(windows)]
mod on_windows {
    use std::sync::mpsc;
    use std::time::Duration;

    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    use tauri::{AppHandle, Manager, WebviewWindow};
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2;
    use webview2_com::{
        CallDevToolsProtocolMethodCompletedHandler, DevToolsProtocolEventReceivedEventHandler,
        take_pwstr,
    };
    use windows::core::{HSTRING, PWSTR, h};

    use super::{Players, asks_for_software};

    const EVENTS: [(&str, &str); 3] = [
        ("playerEventsAdded", "Media.playerEventsAdded"),
        ("playerPropertiesChanged", "Media.playerPropertiesChanged"),
        ("playerErrorsRaised", "Media.playerErrorsRaised"),
    ];
    const LIMIT: Duration = Duration::from_secs(10);

    /// Does something with the window's browser on the thread that owns it, and waits for what it
    /// sends. Never call this on the main thread.
    fn with_browser<T: Send + 'static>(
        window: &WebviewWindow,
        act: impl FnOnce(&ICoreWebView2, mpsc::Sender<T>) -> windows::core::Result<()> + Send + 'static,
    ) -> Result<T, String> {
        let (send, receive) = mpsc::channel();
        let (failed, failure) = mpsc::channel();
        window
            .with_webview(move |webview| {
                // SAFETY: Tauri runs this on the thread that owns the WebView2 objects.
                let browser = unsafe { webview.controller().CoreWebView2() };
                if let Err(error) = browser.and_then(|browser| act(&browser, send)) {
                    // This fails only when the wait below has ended.
                    let _ = failed.send(error);
                }
            })
            .map_err(|error| error.to_string())?;
        receive
            .recv_timeout(LIMIT)
            .map_err(|_| match failure.try_recv() {
                Ok(error) => format!("WebView2 reported {error}."),
                Err(_) => "WebView2 did not answer in 10 seconds.".into(),
            })
    }

    /// Calls a method of the DevTools protocol, and `done` when it has ended, however it ended.
    fn call(
        browser: &ICoreWebView2,
        method: &HSTRING,
        done: impl FnOnce(windows::core::Result<()>) + 'static,
    ) -> windows::core::Result<()> {
        let handler =
            CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |result, _| {
                done(result);
                Ok(())
            }));
        // SAFETY: called on the browser's own thread, and WebView2 keeps the handler.
        unsafe { browser.CallDevToolsProtocolMethod(method, h!("{}"), &handler) }
    }

    fn receive_events(
        browser: &ICoreWebView2,
        app: &AppHandle,
        label: &str,
    ) -> windows::core::Result<()> {
        for (event, full_name) in EVENTS {
            let (app, label) = (app.clone(), label.to_owned());
            let handler =
                DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |_, given| {
                    if let Some(given) = given {
                        let mut data = PWSTR::null();
                        // SAFETY: `data` is this call's own to write to, and `take_pwstr` frees it.
                        let data = unsafe {
                            given.ParameterObjectAsJson(&mut data)?;
                            take_pwstr(data)
                        };
                        app.state::<Players>().add(&label, event, data);
                    }
                    Ok(())
                }));
            // SAFETY: called on the browser's own thread. The token is for removing the handler,
            // which stays for as long as the window does.
            unsafe {
                let mut token = 0;
                browser
                    .GetDevToolsProtocolEventReceiver(&HSTRING::from(full_name))?
                    .add_DevToolsProtocolEventReceived(&handler, &mut token)?;
            }
        }
        Ok(())
    }

    /// Starts to listen anew. The browser tells in full only of players made after this.
    pub fn watch(window: &WebviewWindow) -> Result<(), String> {
        let (app, label) = (window.app_handle().clone(), window.label().to_owned());
        with_browser(window, move |browser, send| {
            let listener = browser.clone();
            // It fails harmlessly when nobody listened yet.
            call(browser, h!("Media.disable"), move |_| {
                let is_first = app.state::<Players>().begin(&label);
                let started = if is_first {
                    receive_events(&listener, &app, &label)
                } else {
                    Ok(())
                };
                let done = send.clone();
                let started = started.and_then(|()| {
                    call(&listener, h!("Media.enable"), move |result| {
                        // This fails only when the wait has ended.
                        let _ = done.send(result.map_err(|error| error.to_string()));
                    })
                });
                if let Err(error) = started {
                    let _ = send.send(Err(error.to_string()));
                }
            })
        })?
    }

    pub fn software_argument(window: &WebviewWindow) -> Option<bool> {
        let id = with_browser(window, |browser, send| {
            let mut id = 0;
            // SAFETY: `id` is this call's own to write to.
            unsafe { browser.BrowserProcessId(&mut id)? };
            let _ = send.send(id);
            Ok(())
        });
        let id = Pid::from_u32(id.ok()?);
        let mut system = System::new().ok()?;
        system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[id]),
            false,
            ProcessRefreshKind::nothing().with_cmd(UpdateKind::Always),
        );
        asks_for_software(system.process(id)?.cmd())
    }
}

#[cfg(test)]
mod tests {
    use super::{Players, asks_for_software};

    #[test]
    fn each_window_is_told_of_its_own_players() {
        let players = Players::default();
        players.add("main", "playerEventsAdded", "too early".into());
        assert!(players.begin("main"));
        assert!(players.begin("software"));
        players.add("main", "playerEventsAdded", "a".into());
        assert_eq!(players.events("main").len(), 1);
        assert!(players.events("software").is_empty());
        assert!(!players.begin("main"));
        assert!(players.events("main").is_empty());
    }

    #[test]
    fn the_argument_is_seen_only_as_a_whole() {
        let other = ["browser.exe", "--disable-accelerated-video-decode-2"];
        assert_eq!(asks_for_software(&other), Some(false));
        let started = ["browser.exe", "--disable-accelerated-video-decode"];
        assert_eq!(asks_for_software(&started), Some(true));
        // Nothing to read is not the same as not there.
        assert_eq!(asks_for_software(&[] as &[&str]), None);
    }
}

//! Opens the app's window, and opens it again if the browser in it is not free yet.
//!
//! WebView2 shares one browser between all windows with the same data folder, and refuses a window
//! whose browser arguments differ from those of the browser that runs. After the app has closed,
//! its browser goes on for a moment. So a start right after it is refused if the arguments have
//! changed, as they do after an update or when the port of the previews has to change.

use std::borrow::Cow;
use std::fmt::Display;
use std::thread;
use std::time::{Duration, Instant};

use tauri::http::{Request, Response, StatusCode};
use tauri::{AppHandle, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

/// How long a browser of the last run may take to end.
const PATIENCE: Duration = Duration::from_secs(20);
const PAUSE: Duration = Duration::from_millis(250);

const NO_WINDOW: &str = "MotionWright could not open its window. Close other copies of it, or \
                         restart the computer, and try again.";

/// Opens the window of `tauri.conf.json`. This comes back at once, and a thread does the work, so
/// that the app can still answer meanwhile. If there can be no window, the app says so and ends.
pub fn open(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || {
        // Without WebView2, Tauri says at each attempt what is missing, so there is only one.
        let has_browser = tauri::webview_version().is_ok();
        let patience = if has_browser {
            PATIENCE
        } else {
            Duration::ZERO
        };
        if keep_trying(patience, PAUSE, |is_first| make(&app, is_first)).is_ok() {
            return;
        }
        if has_browser {
            app.dialog()
                .message(NO_WINDOW)
                .title("MotionWright")
                .kind(MessageDialogKind::Error)
                .blocking_show();
        }
        app.exit(1);
    });
}

/// The browser gets every argument each time. With fewer, a graphic could reach the network.
///
/// The first window is there at once and still empty, because on a computer's first start the
/// browser takes up to ten seconds, and it would seem that nothing happens. The later ones are
/// shown only when they have their browser, so that no empty windows come and go.
fn make(app: &AppHandle, is_first: bool) -> tauri::Result<()> {
    let config = &app.config().app.windows[0];
    let window = WebviewWindowBuilder::from_config(app, config)?
        .visible(is_first)
        .on_web_resource_request(refuse_other_names)
        .build()?;
    if !is_first {
        // These fail only when the app is ending already.
        let _ = window.show();
        let _ = window.set_focus();
    }
    Ok(())
}

/// Gives the app's pages only under their plain name. On Windows the browser asks the app for
/// everything that begins with `http://tauri.`, so also for `tauri.localhost:50123`, and Tauri gives
/// its first page for whatever it does not know. There it would trust that page with its commands.
/// The window's policy keeps a graphic's frame from going there; this holds if it ever does not.
fn refuse_other_names(request: Request<Vec<u8>>, response: &mut Response<Cow<'static, [u8]>>) {
    let name = request.uri().authority();
    if name.is_some_and(|name| name.as_str() == "localhost") {
        return;
    }
    *response = Response::new(Cow::Borrowed(&[]));
    *response.status_mut() = StatusCode::FORBIDDEN;
}

/// Calls `attempt` until it works or the time is over, and tells it whether it is the first try. The
/// first and the last reason go to the log, and `scripts/smoke.mjs` looks for the first one there.
fn keep_trying<T, E: Display>(
    patience: Duration,
    pause: Duration,
    mut attempt: impl FnMut(bool) -> Result<T, E>,
) -> Result<T, E> {
    let start = Instant::now();
    let mut is_logged = false;
    loop {
        let error = match attempt(!is_logged) {
            Ok(done) => return Ok(done),
            Err(error) => error,
        };
        if start.elapsed() >= patience {
            log::error!("The window could not be opened: {error}");
            return Err(error);
        }
        if !is_logged {
            is_logged = true;
            log::warn!("The window could not be opened yet: {error}");
        }
        thread::sleep(pause);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LONG: Duration = Duration::from_secs(60);
    const SHORT: Duration = Duration::from_millis(1);

    #[test]
    fn the_pages_of_the_app_are_given_only_under_their_plain_name() {
        let answer = |address: &str| {
            let request = Request::get(address).body(Vec::new()).unwrap();
            let mut response = Response::new(Cow::Borrowed(&b"the app's page"[..]));
            let policy = "default-src 'self'".parse().unwrap();
            response
                .headers_mut()
                .insert("content-security-policy", policy);
            refuse_other_names(request, &mut response);
            response
        };
        // What wry makes of `http://tauri.localhost/`.
        for address in ["tauri://localhost/", "tauri://localhost/assets/a.js?b"] {
            let response = answer(address);
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.body().len(), 14);
            assert_eq!(response.headers().len(), 1);
        }
        for address in [
            "tauri://localhost:50123/",
            "tauri://localhost:80/index.html",
            "tauri://localhost./",
            "tauri://x.localhost/",
            "tauri://x.localhost:50123/assets/a.js",
            "tauri://me@localhost/",
            "tauri://LOCALHOST/",
            "tauri://tauri.localhost/",
            "/index.html",
        ] {
            let response = answer(address);
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{address}");
            assert!(response.body().is_empty(), "{address}");
            assert!(response.headers().is_empty(), "{address}");
        }
    }

    #[test]
    fn a_window_that_is_refused_at_first_is_made_again() {
        let mut tries = 0;
        let made = keep_trying(LONG, SHORT, |_| {
            tries += 1;
            if tries < 4 { Err("in use") } else { Ok(tries) }
        });
        assert_eq!(made, Ok(4));
    }

    #[test]
    fn only_the_first_try_is_told_to_show_the_window_at_once() {
        let mut shown = Vec::new();
        let _ = keep_trying(LONG, SHORT, |is_first| {
            shown.push(is_first);
            if shown.len() < 3 {
                Err("in use")
            } else {
                Ok(())
            }
        });
        assert_eq!(shown, [true, false, false]);
    }

    #[test]
    fn a_window_that_can_never_be_made_is_given_up() {
        let (start, patience) = (Instant::now(), Duration::from_millis(50));
        let mut tries = 0;
        let made: Result<(), _> = keep_trying(patience, SHORT, |_| {
            tries += 1;
            Err(format!("refused {tries}"))
        });
        assert!(start.elapsed() >= patience, "it gave up too early");
        assert!(tries > 1);
        assert_eq!(made, Err(format!("refused {tries}")), "the last reason");
    }

    #[test]
    fn a_window_that_is_made_at_once_is_made_once() {
        let mut tries = 0;
        let made = keep_trying(LONG, LONG, |_| {
            tries += 1;
            Ok::<_, String>(())
        });
        assert_eq!((made, tries), (Ok(()), 1));
    }

    #[test]
    fn only_this_file_makes_the_window() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let windows = config["app"]["windows"].as_array().unwrap();
        assert_eq!(windows.len(), 1);
        // Tauri would make it itself, once, and stop the app if that failed.
        assert_eq!(windows[0]["create"], false);
    }
}

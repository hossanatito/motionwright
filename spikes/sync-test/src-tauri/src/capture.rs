//! A picture of the window, as WebView2 itself has drawn it.

use tauri::WebviewWindow;

#[cfg(not(windows))]
pub fn capture(_window: &WebviewWindow) -> Result<Vec<u8>, String> {
    Err("this is only possible on Windows.".into())
}

/// A PNG of the window's content. Blocks until WebView2 has made it, so never call it on the main
/// thread, where WebView2 does its work.
#[cfg(windows)]
pub fn capture(window: &WebviewWindow) -> Result<Vec<u8>, String> {
    use std::sync::mpsc;
    use std::time::Duration;

    let (send, receive) = mpsc::channel();
    window
        .with_webview(move |webview| {
            let done = send.clone();
            if let Err(error) = start_capture(&webview, move |result| {
                // This fails only when the wait below has ended.
                let _ = done.send(result);
            }) {
                let _ = send.send(Err(error));
            }
        })
        .map_err(|error| error.to_string())?;
    receive
        .recv_timeout(Duration::from_secs(10))
        .map_err(|_| "WebView2 did not answer in 10 seconds.".to_string())?
        .map_err(|error| format!("WebView2 reported {error}."))
}

#[cfg(windows)]
fn start_capture(
    webview: &tauri::webview::PlatformWebview,
    done: impl FnOnce(windows::core::Result<Vec<u8>>) + 'static,
) -> windows::core::Result<()> {
    use webview2_com::CapturePreviewCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG;
    use windows::Win32::UI::Shell::SHCreateMemStream;

    // SAFETY: Tauri runs this on the thread that owns the WebView2 objects, and WebView2 calls the
    // handler on that thread too. The stream is kept alive by the handler that reads it.
    unsafe {
        let stream = SHCreateMemStream(None)
            .ok_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_OUTOFMEMORY))?;
        let written = stream.clone();
        let handler = CapturePreviewCompletedHandler::create(Box::new(move |result| {
            done(result.and_then(|()| read_all(&written)));
            Ok(())
        }));
        webview.controller().CoreWebView2()?.CapturePreview(
            COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
            &stream,
            &handler,
        )
    }
}

#[cfg(windows)]
fn read_all(stream: &windows::Win32::System::Com::IStream) -> windows::core::Result<Vec<u8>> {
    use windows::Win32::System::Com::STREAM_SEEK_SET;

    let mut bytes = Vec::new();
    let mut part = vec![0u8; 256 * 1024];
    // SAFETY: `Read` is given the address and size of a buffer that outlives the call.
    unsafe {
        stream.Seek(0, STREAM_SEEK_SET, None)?;
        loop {
            let mut read = 0;
            stream
                .Read(part.as_mut_ptr().cast(), part.len() as u32, Some(&mut read))
                .ok()?;
            if read == 0 {
                return Ok(bytes);
            }
            bytes.extend_from_slice(&part[..read as usize]);
        }
    }
}

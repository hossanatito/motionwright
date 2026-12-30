//! Keeping the computer from going to sleep by itself during an export. The screen may still go
//! dark, and the user can still send it to sleep.

/// While this lives, the computer stays awake.
#[must_use]
pub struct Awake {
    #[cfg(windows)]
    _request: Option<windows::Request>,
}

impl Awake {
    pub fn keep() -> Awake {
        Awake {
            #[cfg(windows)]
            _request: windows::Request::new(),
        }
    }
}

// So that it can be named and dropped where there is nothing to do.
#[cfg(not(windows))]
impl Drop for Awake {
    fn drop(&mut self) {}
}

#[cfg(windows)]
mod windows {
    use std::ptr;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Power::{
        POWER_REQUEST_TYPE, PowerClearRequest, PowerCreateRequest, PowerRequestExecutionRequired,
        PowerRequestSystemRequired, PowerSetRequest,
    };
    use windows_sys::Win32::System::SystemServices::POWER_REQUEST_CONTEXT_VERSION;
    use windows_sys::Win32::System::Threading::{
        POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0,
    };

    /// The second keeps a laptop that sleeps with its screen off from pausing the app.
    const KINDS: [POWER_REQUEST_TYPE; 2] =
        [PowerRequestSystemRequired, PowerRequestExecutionRequired];

    pub struct Request {
        handle: HANDLE,
        pub granted: [bool; 2],
    }

    // SAFETY: a handle of a power request can be used from any thread.
    unsafe impl Send for Request {}
    // SAFETY: as above, and nothing here changes through a shared reference.
    unsafe impl Sync for Request {}

    impl Request {
        /// Nothing if Windows refuses. The export goes on without it.
        pub fn new() -> Option<Request> {
            // `powercfg /requests` shows it.
            let mut reason: Vec<u16> = "MotionWright is exporting a video.\0"
                .encode_utf16()
                .collect();
            let context = REASON_CONTEXT {
                Version: POWER_REQUEST_CONTEXT_VERSION,
                Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
                Reason: REASON_CONTEXT_0 {
                    SimpleReasonString: reason.as_mut_ptr(),
                },
            };
            // SAFETY: the context and its text live until after the call, and Windows copies them.
            let handle = unsafe { PowerCreateRequest(ptr::from_ref(&context)) };
            if handle.is_null() || handle == INVALID_HANDLE_VALUE {
                log::warn!("The computer may go to sleep during this export.");
                return None;
            }
            // SAFETY: the handle was just made.
            let granted = KINDS.map(|kind| unsafe { PowerSetRequest(handle, kind) } != 0);
            if !granted[0] {
                log::warn!("The computer may go to sleep during this export.");
            }
            Some(Request { handle, granted })
        }
    }

    impl Drop for Request {
        fn drop(&mut self) {
            for (kind, granted) in KINDS.into_iter().zip(self.granted) {
                if granted {
                    // SAFETY: the handle is ours until it is closed below.
                    unsafe { PowerClearRequest(self.handle, kind) };
                }
            }
            // SAFETY: nothing uses the handle after this.
            unsafe { CloseHandle(self.handle) };
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn windows_grants_the_request() {
            let request = Request::new().expect("Windows should make a request");
            assert!(request.granted[0], "the computer could go to sleep");
        }
    }
}

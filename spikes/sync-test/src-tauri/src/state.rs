//! What Windows says about its sound and its power, where nothing means that it cannot tell, and
//! asking it to stay awake.

#[cfg(windows)]
pub use on_windows::{keep_awake, on_battery, sound_muted, sound_output};

#[cfg(not(windows))]
pub use elsewhere::{keep_awake, on_battery, sound_muted, sound_output};

#[cfg(windows)]
mod on_windows {
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{
        IMMDeviceEnumerator, MMDeviceEnumerator, eConsole, eRender, waveOutGetNumDevs,
    };
    use windows::Win32::System::Com::{
        CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
    };
    use windows::Win32::System::Power::{
        ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED, GetSystemPowerStatus,
        SYSTEM_POWER_STATUS, SetThreadExecutionState,
    };

    /// Whether there is anywhere to play sound.
    pub fn sound_output() -> Option<bool> {
        // SAFETY: it takes nothing and only counts devices.
        Some(unsafe { waveOutGetNumDevs() } > 0)
    }

    /// Whether the usual output is muted or at zero volume.
    pub fn sound_muted() -> Option<bool> {
        // SAFETY: COM is started on this thread before it is used, and ended after the last COM
        // object is gone, once for each successful start.
        unsafe {
            let started = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
            let muted = usual_output_is_muted().ok();
            if started {
                CoUninitialize();
            }
            muted
        }
    }

    /// # Safety
    /// COM must be running on this thread.
    unsafe fn usual_output_is_muted() -> windows::core::Result<bool> {
        unsafe {
            let outputs: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let volume: IAudioEndpointVolume = outputs
                .GetDefaultAudioEndpoint(eRender, eConsole)?
                .Activate(CLSCTX_ALL, None)?;
            Ok(volume.GetMute()?.as_bool() || volume.GetMasterVolumeLevelScalar()? == 0.0)
        }
    }

    /// Keeps the computer awake and its screen on, or no longer. Windows remembers this for the
    /// thread that asks, so always ask on the same one, which must live on.
    pub fn keep_awake(on: bool) -> bool {
        let wanted = if on {
            ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED
        } else {
            ES_CONTINUOUS
        };
        // SAFETY: it takes only flags. It gives the state before, or 0 when it failed.
        unsafe { SetThreadExecutionState(wanted) }.0 != 0
    }

    pub fn on_battery() -> Option<bool> {
        let mut status = SYSTEM_POWER_STATUS::default();
        // SAFETY: `status` is this call's own to write to.
        unsafe { GetSystemPowerStatus(&mut status) }.ok()?;
        match status.ACLineStatus {
            0 => Some(true),
            1 => Some(false),
            _ => None,
        }
    }
}

#[cfg(not(windows))]
mod elsewhere {
    pub fn keep_awake(_on: bool) -> bool {
        false
    }

    pub fn sound_output() -> Option<bool> {
        None
    }

    pub fn sound_muted() -> Option<bool> {
        None
    }

    pub fn on_battery() -> Option<bool> {
        None
    }
}

#[cfg(test)]
mod tests {
    #[test]
    #[cfg(windows)]
    fn windows_can_be_kept_awake_and_let_go() {
        assert!(super::keep_awake(true));
        assert!(super::keep_awake(false));
    }

    /// There is no telling what the machine that runs this is like, only that asking is safe.
    #[test]
    fn can_be_asked_again_and_again() {
        for _ in 0..3 {
            let _ = (
                super::sound_output(),
                super::sound_muted(),
                super::on_battery(),
            );
        }
    }
}

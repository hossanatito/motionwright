//! Keeps a program and every program that it starts together, so that all of them end at once.

use std::io;

use tokio::process::{Child, Command};

/// A program with all that it started, and what those started in turn. Dropping it ends them.
///
/// On Windows it is a job object. Windows ends the programs in it also when MotionWright itself
/// ends without a chance to clean up, as in a crash or from Task Manager. Elsewhere it is a
/// process group, which only MotionWright can end: after a crash, the helper leaves because its
/// input closes. A program can also leave a process group. Puppeteer has Chrome do so.
pub(crate) struct ProcessGroup(system::Group);

impl ProcessGroup {
    /// Starts a program in a group of its own, without a console window.
    pub fn spawn(command: &mut Command) -> io::Result<(Child, ProcessGroup)> {
        let (child, group) = system::spawn(command.kill_on_drop(true))?;
        Ok((child, ProcessGroup(group)))
    }

    /// Ends every program in the group that still runs. It does not wait for that.
    pub fn end(&self) {
        self.0.end();
    }
}

impl Drop for ProcessGroup {
    fn drop(&mut self) {
        self.end();
    }
}

#[cfg(unix)]
mod system {
    use super::*;

    /// The group's number, which is that of the program that began it.
    pub struct Group(Option<libc::pid_t>);

    pub fn spawn(command: &mut Command) -> io::Result<(Child, Group)> {
        let child = command.process_group(0).spawn()?;
        let group = child.id().and_then(|id| id.try_into().ok());
        Ok((child, Group(group)))
    }

    impl Group {
        pub fn end(&self) {
            if let Some(group) = self.0 {
                // SAFETY: this only sends a signal. It fails if no program is left in the group.
                unsafe { libc::killpg(group, libc::SIGKILL) };
            }
        }
    }
}

#[cfg(windows)]
mod system {
    use std::io::ErrorKind;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::ptr::null;

    use windows_sys::Win32::Foundation::{ERROR_NO_MORE_FILES, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject,
    };
    use windows_sys::Win32::System::Threading::{
        CREATE_NO_WINDOW, CREATE_SUSPENDED, OpenThread, ResumeThread, THREAD_SUSPEND_RESUME,
    };

    use super::*;

    /// A job object. Only this program has it open, so Windows closes it when this program ends.
    pub struct Group(OwnedHandle);

    pub fn spawn(command: &mut Command) -> io::Result<(Child, Group)> {
        let group = Group::new()?;
        // The program waits until it is in the job, so that it can start nothing outside it.
        // What it starts shares its console, which has no window.
        let child = command
            .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
            .spawn()?;
        // If either fails, dropping `child` ends the program.
        group.add(&child)?;
        resume(&child)?;
        Ok((child, group))
    }

    impl Group {
        fn new() -> io::Result<Group> {
            // SAFETY: both arguments may be null. The handle, if there is one, is ours alone.
            let job = unsafe {
                let job = CreateJobObjectW(null(), null());
                if job.is_null() {
                    return Err(io::Error::last_os_error());
                }
                OwnedHandle::from_raw_handle(job)
            };
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            // SAFETY: the pointer and the size are those of `limits`, which is of the kind that
            // is named.
            check(unsafe {
                SetInformationJobObject(
                    job.as_raw_handle(),
                    JobObjectExtendedLimitInformation,
                    (&raw const limits).cast(),
                    size_of_val(&limits) as u32,
                )
            })?;
            Ok(Group(job))
        }

        fn add(&self, child: &Child) -> io::Result<()> {
            let process = child.raw_handle().ok_or(ErrorKind::NotFound)?;
            // SAFETY: both handles are open.
            check(unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), process) })
        }

        pub fn end(&self) {
            // SAFETY: the handle is open. It fails only if it may not end a program.
            unsafe { TerminateJobObject(self.0.as_raw_handle(), 1) };
        }
    }

    /// Lets a program run that was started suspended. The standard library does not give its
    /// thread away, so it is looked up.
    fn resume(child: &Child) -> io::Result<()> {
        let id = child.id().ok_or(ErrorKind::NotFound)?;
        // SAFETY: the handle, if there is one, is ours alone.
        let threads = unsafe {
            let threads = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
            if threads == INVALID_HANDLE_VALUE {
                return Err(io::Error::last_os_error());
            }
            OwnedHandle::from_raw_handle(threads)
        };
        let mut thread = THREADENTRY32 {
            dwSize: size_of::<THREADENTRY32>() as u32,
            ..Default::default()
        };
        let mut resumed = false;
        // SAFETY: the handle is open, and `thread` says how large it is.
        let mut more = check(unsafe { Thread32First(threads.as_raw_handle(), &mut thread) });
        while more.is_ok() {
            if thread.th32OwnerProcessID == id {
                resume_thread(thread.th32ThreadID)?;
                resumed = true;
            }
            // SAFETY: as above.
            more = check(unsafe { Thread32Next(threads.as_raw_handle(), &mut thread) });
        }
        match more {
            Err(error) if error.raw_os_error() != Some(ERROR_NO_MORE_FILES as i32) => Err(error),
            _ if !resumed => Err(ErrorKind::NotFound.into()),
            _ => Ok(()),
        }
    }

    fn resume_thread(id: u32) -> io::Result<()> {
        // SAFETY: the handle, if there is one, is ours alone.
        let thread = unsafe {
            let thread: HANDLE = OpenThread(THREAD_SUSPEND_RESUME, 0, id);
            if thread.is_null() {
                return Err(io::Error::last_os_error());
            }
            OwnedHandle::from_raw_handle(thread)
        };
        // SAFETY: the handle is open.
        match unsafe { ResumeThread(thread.as_raw_handle()) } {
            u32::MAX => Err(io::Error::last_os_error()),
            _ => Ok(()),
        }
    }

    /// Windows answers with zero when something failed.
    fn check(answer: i32) -> io::Result<()> {
        if answer == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

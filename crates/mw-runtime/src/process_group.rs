//! Keeps a program and every program that it starts together, so that all of them end at once.

use std::collections::BTreeMap;
use std::io;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use tokio::process::{Child, Command};
use tokio::sync::watch;
use tokio::time::timeout;

use crate::helper::lock;

/// A program with all that it started, and what those started in turn. Dropping it ends them.
///
/// On Windows it is a job object. Windows ends the programs in it also when MotionWright itself
/// ends without a chance to clean up, as in a crash or from Task Manager. One gap is left: a
/// program is there for a moment before it is in its job. If MotionWright is ended from outside in
/// that moment, the program stays, suspended, and has to be ended by hand.
///
/// Elsewhere it is a process group, which only MotionWright can end: after a crash, the helper
/// leaves because its input closes. A program can also leave a process group. Puppeteer has Chrome
/// do so.
pub(crate) struct ProcessGroup {
    group: Arc<system::Group>,
    id: u64,
    register: &'static Register,
}

/// What a program is for, which says how it ends when the app closes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    /// It is asked to leave, so that it can clean up.
    Helper,
    /// It is ended at once.
    Tool,
}

/// Every program that MotionWright runs or is starting.
struct Register {
    programs: Mutex<Programs>,
    /// How many programs are being started.
    starting: watch::Sender<usize>,
}

#[derive(Default)]
struct Programs {
    closing: bool,
    next_id: u64,
    running: BTreeMap<u64, (Kind, Arc<system::Group>)>,
}

static REGISTER: LazyLock<Register> = LazyLock::new(Register::new);

/// Ends every program for good, because the app is closing. From now on none is started. Tools
/// such as FFmpeg are ended at once. `helper_leaves` should ask the helper to leave and wait for
/// it. Programs that are just being started are waited for, and ended too: ended half-way, a start
/// could leave a program behind. All this takes no longer than `limit`, after which whatever still
/// runs is ended.
pub async fn end_all(helper_leaves: impl Future<Output = ()>, limit: Duration) {
    REGISTER.end_all(helper_leaves, limit).await;
}

/// Whether the app is closing, so that a program that ended or did not start is no failure.
pub(crate) fn is_closing() -> bool {
    lock(&REGISTER.programs).closing
}

impl Register {
    fn new() -> Register {
        Register {
            programs: Mutex::default(),
            starting: watch::Sender::new(0),
        }
    }

    /// Starts a program with `spawn`, unless the app is closing. This can block for a long time.
    fn start(
        &'static self,
        kind: Kind,
        spawn: impl FnOnce() -> io::Result<(Child, system::Group)>,
    ) -> io::Result<(Child, ProcessGroup)> {
        let closing = || io::Error::other("MotionWright is closing.");
        // Dropped last, once the program is known here or has been ended.
        let _starting = self.begin().ok_or_else(closing)?;
        let (child, group) = spawn()?;
        let group = Arc::new(group);

        let mut programs = lock(&self.programs);
        if programs.closing {
            // Dropping `child` waits for its end in the background.
            group.end();
            return Err(closing());
        }
        let id = programs.next_id;
        programs.next_id += 1;
        programs.running.insert(id, (kind, group.clone()));
        let register = self;
        Ok((
            child,
            ProcessGroup {
                group,
                id,
                register,
            },
        ))
    }

    /// Counts a start until the answer is dropped. There is none if the app is closing.
    fn begin(&self) -> Option<Starting<'_>> {
        let programs = lock(&self.programs);
        if programs.closing {
            return None;
        }
        // Still under the lock, so that closing either stops this start or sees it.
        self.starting.send_modify(|count| *count += 1);
        Some(Starting(&self.starting))
    }

    async fn end_all(&self, helper_leaves: impl Future<Output = ()>, limit: Duration) {
        lock(&self.programs).closing = true;
        self.end(|kind| kind == Kind::Tool);
        let mut starting = self.starting.subscribe();
        let _ = timeout(limit, async {
            // The count's sender is in `self`, so waiting for it cannot fail.
            tokio::join!(helper_leaves, starting.wait_for(|count| *count == 0))
        })
        .await;
        self.end(|_| true);
    }

    fn end(&self, which: impl Fn(Kind) -> bool) {
        for (kind, group) in lock(&self.programs).running.values() {
            if which(*kind) {
                group.end();
            }
        }
    }
}

/// One start that is under way.
struct Starting<'a>(&'a watch::Sender<usize>);

impl Drop for Starting<'_> {
    fn drop(&mut self) {
        self.0.send_modify(|count| *count -= 1);
    }
}

impl ProcessGroup {
    /// Starts a program in a group of its own, without a console window.
    pub fn spawn(kind: Kind, command: &mut Command) -> io::Result<(Child, ProcessGroup)> {
        REGISTER.start(kind, || system::spawn(command.kill_on_drop(true)))
    }

    /// Ends every program in the group that still runs. It does not wait for that.
    pub fn end(&self) {
        self.group.end();
    }
}

impl Drop for ProcessGroup {
    fn drop(&mut self) {
        self.end();
        lock(&self.register.programs).running.remove(&self.id);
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
        // The program waits until it is in the job, so that it can start nothing outside it. Only
        // MotionWright's own end between here and `add` could leave it behind, which is why
        // `end_all` waits for starts.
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

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Instant;

    use tokio::sync::oneshot;
    use tokio::task::spawn_blocking;
    use tokio::time::sleep;

    use super::*;

    const PATIENCE: Duration = Duration::from_secs(20);

    /// One for a test alone, because closing is for good.
    fn register() -> &'static Register {
        Box::leak(Box::new(Register::new()))
    }

    /// A program that writes a file after a second and then stays for a while.
    fn program(file: &Path) -> io::Result<(Child, system::Group)> {
        let script = "setTimeout(() => fs.writeFileSync(process.argv[1], ''), 1000);
                      setTimeout(() => {}, 5000);";
        let mut command = Command::new("node");
        command.args(["-e", script]).arg(file).kill_on_drop(true);
        system::spawn(&mut command)
    }

    async fn ends(mut child: Child) {
        let ended = timeout(Duration::from_secs(3), child.wait()).await;
        ended.expect("the program still runs").unwrap();
    }

    #[tokio::test]
    async fn closing_waits_for_a_start_that_is_under_way_and_ends_the_program() {
        for kind in [Kind::Helper, Kind::Tool] {
            let register = register();
            let temp = tempfile::tempdir().unwrap();
            let file = temp.path().join("it ran");
            let (begun, has_begun) = oneshot::channel();
            let spawned = Arc::new(AtomicBool::new(false));
            let start = spawn_blocking({
                let (file, spawned) = (file.clone(), spawned.clone());
                move || {
                    register.start(kind, || {
                        begun.send(()).unwrap();
                        // Antivirus software examines the program.
                        std::thread::sleep(Duration::from_millis(500));
                        let program = program(&file);
                        spawned.store(true, Ordering::SeqCst);
                        program
                    })
                }
            });
            has_begun.await.unwrap();
            register.end_all(async {}, PATIENCE).await;
            assert!(
                spawned.load(Ordering::SeqCst),
                "{kind:?} was not waited for"
            );
            assert!(start.await.unwrap().is_err());
            sleep(Duration::from_millis(1500)).await;
            assert!(!file.exists(), "{kind:?} was not ended");
        }
    }

    #[tokio::test]
    async fn nothing_starts_once_the_app_is_closing() {
        let register = register();
        register.end_all(async {}, PATIENCE).await;
        let started = register.start(Kind::Tool, || panic!("it should not be started"));
        assert!(started.is_err());
    }

    #[tokio::test]
    async fn closing_ends_tools_at_once_and_gives_the_helper_time() {
        let register = register();
        let temp = tempfile::tempdir().unwrap();
        let start = |kind| register.start(kind, || program(&temp.path().join("file")));
        let (tool, _tool_group) = start(Kind::Tool).unwrap();
        let (mut helper, _helper_group) = start(Kind::Helper).unwrap();
        let leaves = async {
            ends(tool).await;
            assert!(
                helper.try_wait().unwrap().is_none(),
                "the helper had no time"
            );
        };
        register.end_all(leaves, PATIENCE).await;
        // A helper that has not left is ended too.
        ends(helper).await;
    }

    #[tokio::test]
    async fn closing_takes_no_longer_than_it_may() {
        let register = register();
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("file");
        let (helper, _group) = register.start(Kind::Helper, || program(&file)).unwrap();
        let begun = Instant::now();
        register
            .end_all(std::future::pending(), Duration::from_millis(200))
            .await;
        assert!(begun.elapsed() < Duration::from_secs(2));
        ends(helper).await;
    }

    #[tokio::test]
    async fn a_program_that_has_ended_is_forgotten() {
        let register = register();
        let temp = tempfile::tempdir().unwrap();
        let started = register.start(Kind::Tool, || program(&temp.path().join("file")));
        drop(started.unwrap());
        assert!(lock(&register.programs).running.is_empty());
        let failed = register.start(Kind::Tool, || Err(io::ErrorKind::NotFound.into()));
        assert!(failed.is_err());
        assert_eq!(*register.starting.borrow(), 0);
    }
}

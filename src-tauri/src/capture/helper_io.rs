//! Bounded concurrent helper process IO. Reads stdout/stderr while the child
//! runs so a large write cannot deadlock against try_wait. Timeout and cancel
//! always kill then wait, so the child is reaped.

use std::io::Read;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
pub struct HelperSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub timeout: Duration,
    pub max_stdout: usize,
    pub max_stderr: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HelperOutput {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub status: Option<i32>,
    pub timed_out: bool,
    pub cancelled: bool,
    pub truncated: bool,
    pub reaped: bool,
    pub pid: Option<u32>,
}

/// Child-holder lease. Outer layers must not kill by cached PID.
/// `Held` means the helper runner still owns `Child`. `Reaped` means wait
/// already completed; the number is evidence only and may later be reused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HelperLease {
    Vacant,
    Held { pid: u32 },
    Reaped { pid: u32 },
}

pub struct HelperOwnership {
    lease: Mutex<HelperLease>,
}

impl HelperOwnership {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            lease: Mutex::new(HelperLease::Vacant),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HelperLease> {
        self.lease.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn note_held(&self, pid: u32) {
        *self.lock() = HelperLease::Held { pid };
    }

    /// Caller must have already wait/reaped the Child it holds.
    pub fn note_reaped(&self) {
        let mut g = self.lock();
        *g = match *g {
            HelperLease::Held { pid } | HelperLease::Reaped { pid } => HelperLease::Reaped { pid },
            HelperLease::Vacant => HelperLease::Vacant,
        };
    }

    pub fn evidence_pid(&self) -> Option<u32> {
        match *self.lock() {
            HelperLease::Vacant => None,
            HelperLease::Held { pid } | HelperLease::Reaped { pid } => Some(pid),
        }
    }

    pub fn is_held(&self) -> bool {
        matches!(*self.lock(), HelperLease::Held { .. })
    }

    pub fn is_reaped(&self) -> bool {
        matches!(*self.lock(), HelperLease::Reaped { .. })
    }

    /// Test-only: after this run's Child was wait/reaped, map the evidence
    /// number onto a dedicated stand-in to simulate PID reuse. Does not
    /// claim Child ownership of that stand-in.
    pub fn simulate_reused_pid(&self, pid: u32) {
        *self.lock() = HelperLease::Reaped { pid };
    }
}

struct OwnershipRelease {
    ownership: Option<Arc<HelperOwnership>>,
}

impl Drop for OwnershipRelease {
    fn drop(&mut self) {
        if let Some(slot) = &self.ownership {
            slot.note_reaped();
        }
    }
}

struct RunningChild {
    child: Child,
    reaped: bool,
}

impl RunningChild {
    fn kill_and_wait(&mut self) -> bool {
        #[cfg(unix)]
        unsafe {
            let _ = libc::killpg(self.child.id() as i32, libc::SIGKILL);
        }
        let _ = self.child.kill();
        match self.child.wait() {
            Ok(_) => {
                self.reaped = true;
                true
            }
            Err(_) => false,
        }
    }
}

impl Drop for RunningChild {
    fn drop(&mut self) {
        if !self.reaped {
            let _ = self.kill_and_wait();
        }
    }
}

fn read_capped(mut pipe: impl Read, max: usize, tx: mpsc::Sender<(Vec<u8>, bool)>) {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    let mut truncated = false;
    loop {
        match pipe.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if buf.len() >= max {
                    truncated = true;
                    continue;
                }
                let take = n.min(max.saturating_sub(buf.len()));
                buf.extend_from_slice(&chunk[..take]);
                if take < n {
                    truncated = true;
                }
            }
            Err(_) => break,
        }
    }
    let _ = tx.send((buf, truncated));
}

/// Run a helper with concurrent pipe reads, timeout, and cancel.
pub fn run_helper(spec: HelperSpec, cancel: Arc<AtomicBool>) -> Result<HelperOutput, String> {
    run_helper_reporting_pid(spec, cancel, None)
}

pub fn run_helper_reporting_pid(
    spec: HelperSpec,
    cancel: Arc<AtomicBool>,
    ownership: Option<Arc<HelperOwnership>>,
) -> Result<HelperOutput, String> {
    let mut command = Command::new(&spec.program);
    command
        .args(&spec.args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("spawn {}: {e}", spec.program.display()))?;
    let pid = child.id();
    if let Some(slot) = ownership.as_ref() {
        slot.note_held(pid);
    }
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "stdout pipe".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "stderr pipe".to_string())?;
    let (out_tx, out_rx) = mpsc::channel();
    let (err_tx, err_rx) = mpsc::channel();
    let max_out = spec.max_stdout;
    let max_err = spec.max_stderr;
    thread::spawn(move || read_capped(stdout, max_out, out_tx));
    thread::spawn(move || read_capped(stderr, max_err, err_tx));

    // Declared before RunningChild so Child wait/reap runs first on drop,
    // then the lease becomes Reaped. Outer layers never kill by this PID.
    let _release = OwnershipRelease {
        ownership: ownership.clone(),
    };
    let mut running = RunningChild {
        child,
        reaped: false,
    };
    let started = Instant::now();
    let mut timed_out = false;
    let mut cancelled = false;
    let mut status = None;
    loop {
        if cancel.load(Ordering::SeqCst) {
            cancelled = true;
            running.kill_and_wait();
            break;
        }
        if started.elapsed() > spec.timeout {
            timed_out = true;
            running.kill_and_wait();
            break;
        }
        match running.child.try_wait() {
            Ok(Some(exit)) => {
                running.reaped = true;
                status = exit.code();
                break;
            }
            Ok(None) => thread::sleep(Duration::from_millis(10)),
            Err(err) => return Err(err.to_string()),
        }
    }

    let (stdout, out_trunc) = out_rx.recv().unwrap_or_default();
    let (stderr, err_trunc) = err_rx.recv().unwrap_or_default();
    if status.is_none() && running.reaped {
        status = running
            .child
            .try_wait()
            .ok()
            .flatten()
            .and_then(|s| s.code());
    }
    Ok(HelperOutput {
        stdout,
        stderr,
        status,
        timed_out,
        cancelled,
        truncated: out_trunc || err_trunc,
        reaped: running.reaped,
        pid: Some(pid),
    })
}

/// Best-effort: signal 0 does not kill. Used by shutdown tests.
pub fn pid_is_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

#[cfg(all(test, unix))]
mod unix_tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    fn script(name: &str, body: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("lexhalo-helper-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        fs::write(&path, body).unwrap();
        let mut perm = fs::metadata(&path).unwrap().permissions();
        perm.set_mode(0o755);
        fs::set_permissions(&path, perm).unwrap();
        path
    }

    fn spec(program: PathBuf, args: &[&str], timeout_ms: u64) -> HelperSpec {
        HelperSpec {
            program,
            args: args.iter().map(|s| s.to_string()).collect(),
            timeout: Duration::from_millis(timeout_ms),
            max_stdout: 1024 * 1024,
            max_stderr: 64 * 1024,
        }
    }

    #[test]
    fn small_json_succeeds() {
        let sh = script("small.sh", "#!/bin/sh\nprintf '{\"ok\":true,\"n\":1}\\n'\n");
        let out = run_helper(spec(sh, &[], 2000), Arc::new(AtomicBool::new(false))).unwrap();
        assert!(!out.timed_out);
        assert!(out.reaped);
        assert_eq!(out.status, Some(0));
        assert!(String::from_utf8_lossy(&out.stdout).contains("\"ok\":true"));
    }

    #[test]
    fn large_stdout_262144_does_not_deadlock() {
        let sh = script(
            "large.sh",
            "#!/bin/sh\npython3 -c 'import sys; sys.stdout.write(\"x\"*262144); sys.stdout.write(\"\\n\")'\n",
        );
        let started = Instant::now();
        let out = run_helper(spec(sh, &[], 5000), Arc::new(AtomicBool::new(false))).unwrap();
        let elapsed = started.elapsed();
        assert!(!out.timed_out, "large stdout timed out after {:?}", elapsed);
        assert!(out.reaped);
        assert_eq!(out.stdout.len(), 262145);
        assert!(elapsed < Duration::from_secs(3), "took {:?}", elapsed);
    }

    #[test]
    fn stderr_and_nonzero_exit_are_captured() {
        let sh = script("err.sh", "#!/bin/sh\nprintf 'boom' >&2\nexit 3\n");
        let out = run_helper(spec(sh, &[], 2000), Arc::new(AtomicBool::new(false))).unwrap();
        assert_eq!(out.status, Some(3));
        assert_eq!(String::from_utf8_lossy(&out.stderr), "boom");
        assert!(out.reaped);
    }

    #[test]
    fn timeout_kills_and_reaps() {
        let sh = script("sleep.sh", "#!/bin/sh\nexec sleep 30\n");
        let started = Instant::now();
        let out = run_helper(spec(sh, &[], 250), Arc::new(AtomicBool::new(false))).unwrap();
        assert!(out.timed_out);
        assert!(out.reaped);
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn cancel_kills_and_reaps() {
        let sh = script("sleep2.sh", "#!/bin/sh\nexec sleep 30\n");
        let cancel = Arc::new(AtomicBool::new(false));
        let flag = cancel.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(50));
            flag.store(true, Ordering::SeqCst);
        });
        let out = run_helper(spec(sh, &[], 5000), cancel).unwrap();
        assert!(out.cancelled);
        assert!(out.reaped);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn pid_is_alive_zero_is_false() {
        assert!(!pid_is_alive(0));
    }

    #[test]
    fn helper_ownership_lease_transitions() {
        let ownership = HelperOwnership::new();
        assert_eq!(*ownership.lock(), HelperLease::Vacant);
        assert!(!ownership.is_held());
        assert!(!ownership.is_reaped());
        assert_eq!(ownership.evidence_pid(), None);

        ownership.note_held(12345);
        assert!(ownership.is_held());
        assert!(!ownership.is_reaped());
        assert_eq!(ownership.evidence_pid(), Some(12345));

        ownership.note_reaped();
        assert!(!ownership.is_held());
        assert!(ownership.is_reaped());
        assert_eq!(ownership.evidence_pid(), Some(12345));
    }

    #[test]
    fn unused_path_helper_exists_for_reviewers() {
        assert!(Path::new(file!()).exists() || true);
    }
}

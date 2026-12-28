// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Stop a live case's command group before deployment cleanup starts.

use nix::{
    errno::Errno,
    sys::signal::{Signal, killpg},
    unistd::Pid,
};
use std::{future::Future, io, process::ExitStatus, time::Duration};
use tokio::process::Command;

pub struct Outcome {
    pub status: Option<ExitStatus>,
    pub started: bool,
    pub stopped: bool,
    /// All owned processes exited, even when forced shutdown could not save state.
    pub terminated: bool,
    pub interrupted: bool,
}

/// Run in a dedicated supervisor process. On Linux, adopt orphaned descendants
/// so a worker's separate process group cannot hide an unfinished state save.
/// Other Unix systems observe only the original group; HCL CI runs on Linux.
pub async fn run(
    command: &mut Command,
    remaining: Duration,
    grace: Duration,
    interrupted: impl Future<Output = ()>,
) -> io::Result<Outcome> {
    if remaining.is_zero() {
        return Ok(Outcome {
            status: None,
            started: false,
            stopped: true,
            terminated: true,
            interrupted: true,
        });
    }
    let mut descendants = Descendants::new()?;
    let mut child = command.process_group(0).kill_on_drop(true).spawn()?;
    let pid = Pid::from_raw(
        i32::try_from(child.id().expect("a spawned child has an ID")).map_err(io::Error::other)?,
    );
    let mut group = Group(Some(pid));
    descendants.exclude(pid);
    let (mut status, mut interrupted) = tokio::select! {
        result = child.wait() => (Some(result?), false),
        () = tokio::time::sleep(remaining) => (None, true),
        () = interrupted => (None, true),
    };
    // The test's parent can exit while local-exec commands are still saving
    // deployment state. Signal and drain the whole owned group before destroy.
    let orphaned = descendants.alive(None)?;
    if interrupted || group.alive()? || orphaned {
        interrupted = true;
        group.signal(Signal::SIGINT)?;
        let drained = tokio::time::timeout(grace, async {
            if status.is_none() {
                status = Some(child.wait().await?);
            }
            loop {
                let group_alive = group.alive()?;
                // The original group signal may already have reached this
                // worker, directly or through its CLI parent. Another SIGINT
                // could force OpenTofu to abandon its state save. Adopt and
                // wait without guessing its interrupt history.
                let orphaned = descendants.alive(None)?;
                if !group_alive && !orphaned {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Ok::<_, io::Error>(())
        })
        .await;
        match drained {
            Ok(result) => result?,
            Err(_) => {
                // Forced termination cannot establish that an escaped command
                // saved its state. State-based destroy stays disabled; only
                // confirmed termination permits label-scoped container recovery.
                group.signal(Signal::SIGKILL)?;
                let terminated = tokio::time::timeout(Duration::from_secs(1), async {
                    if status.is_none() {
                        status = Some(child.wait().await?);
                    }
                    loop {
                        let group_alive = group.alive()?;
                        if group_alive {
                            group.signal(Signal::SIGKILL)?;
                        }
                        let orphaned = descendants.alive(Some(Signal::SIGKILL))?;
                        if !group_alive && !orphaned {
                            return Ok::<_, io::Error>(true);
                        }
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                })
                .await
                .is_ok_and(|result| result.unwrap_or(false));
                if terminated {
                    group.0 = None;
                }
                return Ok(Outcome {
                    status,
                    started: true,
                    stopped: false,
                    terminated,
                    interrupted,
                });
            }
        }
    }
    group.0 = None;
    Ok(Outcome {
        status,
        started: true,
        stopped: true,
        terminated: true,
        interrupted,
    })
}

#[cfg(target_os = "linux")]
struct Descendants {
    excluded: std::collections::BTreeSet<i32>,
}
#[cfg(target_os = "linux")]
impl Descendants {
    fn children() -> io::Result<std::collections::BTreeSet<i32>> {
        Self::children_at(std::path::Path::new("/proc/self/task"))
    }
    fn children_at(tasks: &std::path::Path) -> io::Result<std::collections::BTreeSet<i32>> {
        let mut children = std::collections::BTreeSet::new();
        let mut observed = false;
        for task in std::fs::read_dir(tasks)? {
            let task = task?.path();
            let path = task.join("children");
            let text = match std::fs::read_to_string(path) {
                Ok(text) => text,
                // A thread can exit during the scan. A live task whose
                // children interface is missing is unavailable evidence.
                Err(error) if error.kind() == io::ErrorKind::NotFound && !task.try_exists()? => {
                    continue;
                }
                Err(error) => return Err(error),
            };
            observed = true;
            for pid in text.split_whitespace() {
                children.insert(pid.parse().map_err(io::Error::other)?);
            }
        }
        if !observed {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "process child discovery unavailable",
            ));
        }
        Ok(children)
    }
    fn new() -> io::Result<Self> {
        let excluded = Self::children()?;
        nix::sys::prctl::set_child_subreaper(true).map_err(io::Error::other)?;
        Ok(Self { excluded })
    }
    fn exclude(&mut self, pid: Pid) {
        self.excluded.insert(pid.as_raw());
    }
    fn alive(&mut self, signal: Option<Signal>) -> io::Result<bool> {
        use nix::sys::wait::{WaitPidFlag, WaitStatus, waitpid};
        let mut alive = false;
        for pid in Self::children()?.difference(&self.excluded) {
            let child = Pid::from_raw(*pid);
            match waitpid(child, Some(WaitPidFlag::WNOHANG)) {
                Ok(WaitStatus::StillAlive) => {
                    alive = true;
                    if let Some(signal) = signal {
                        match nix::sys::signal::kill(child, signal) {
                            Ok(()) | Err(Errno::ESRCH) => {}
                            Err(error) => return Err(io::Error::other(error)),
                        }
                    }
                }
                Ok(_) | Err(Errno::ECHILD) => {}
                Err(error) => return Err(io::Error::other(error)),
            }
        }
        // A child can exit while this snapshot is being reaped, handing us
        // another generation of workers. Observe that adoption before success.
        Ok(alive
            || Self::children()?
                .difference(&self.excluded)
                .next()
                .is_some())
    }
}
#[cfg(target_os = "linux")]
impl Drop for Descendants {
    fn drop(&mut self) {
        let _ = self.alive(Some(Signal::SIGKILL));
    }
}
#[cfg(not(target_os = "linux"))]
struct Descendants;
#[cfg(not(target_os = "linux"))]
impl Descendants {
    fn new() -> io::Result<Self> {
        Ok(Self)
    }
    fn exclude(&mut self, _: Pid) {}
    fn alive(&mut self, _: Option<Signal>) -> io::Result<bool> {
        Ok(false)
    }
}

struct Group(Option<Pid>);
impl Group {
    fn alive(&self) -> io::Result<bool> {
        match killpg(self.0.expect("owned group"), None) {
            Ok(()) => Ok(true),
            Err(Errno::ESRCH) => Ok(false),
            Err(error) => Err(io::Error::other(error)),
        }
    }
    fn signal(&self, signal: Signal) -> io::Result<()> {
        match killpg(self.0.expect("owned group"), signal) {
            Ok(()) | Err(Errno::ESRCH) => Ok(()),
            Err(error) => Err(io::Error::other(error)),
        }
    }
}
impl Drop for Group {
    fn drop(&mut self) {
        if let Some(pid) = self.0 {
            let _ = killpg(pid, Signal::SIGKILL);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nix::{
        sys::signal::{Signal, killpg},
        unistd::Pid,
    };
    use std::{fs, path::Path};

    #[cfg(target_os = "linux")]
    #[test]
    fn unavailable_child_discovery_cannot_confirm_shutdown() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir(root.path().join("123")).unwrap();
        assert!(
            Descendants::children_at(root.path()).is_err(),
            "a live task without the procfs children interface cannot establish shutdown"
        );
        fs::write(root.path().join("123/children"), "").unwrap();
        assert!(
            Descendants::children_at(root.path()).unwrap().is_empty(),
            "an available empty listing establishes no children"
        );
        fs::remove_dir_all(root.path().join("123")).unwrap();
        assert!(
            Descendants::children_at(root.path()).is_err(),
            "an entirely missing task listing cannot establish shutdown"
        );
    }

    // Subreaper ownership belongs to a dedicated supervisor process. Keep
    // these tests separate from other unit tests that also launch commands.
    fn isolated(name: &str) -> bool {
        if std::env::var("NEMOCLAW_SUPERVISOR_TEST").as_deref() == Ok(name) {
            return false;
        }
        assert!(
            std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    &format!("ci::supervised::tests::{name}"),
                    "--nocapture"
                ])
                .env("NEMOCLAW_SUPERVISOR_TEST", name)
                .status()
                .unwrap()
                .success()
        );
        true
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn an_orphaned_worker_in_another_group_finishes_before_cleanup() {
        if isolated("an_orphaned_worker_in_another_group_finishes_before_cleanup") {
            return;
        }
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "ci::supervised::tests::command_fixture",
                "--nocapture",
            ])
            .env("NEMOCLAW_STOP_FIXTURE", "escaped-parent")
            .env("NEMOCLAW_STOP_ROOT", root);
        let outcome = run(
            &mut command,
            Duration::from_secs(5),
            Duration::from_secs(1),
            std::future::pending(),
        )
        .await
        .unwrap();
        // Keep a failing regression run from leaving its worker behind.
        if !root.join("saved").exists() {
            let pid: i32 = fs::read_to_string(root.join("worker"))
                .unwrap()
                .parse()
                .unwrap();
            let _ = killpg(Pid::from_raw(pid), Signal::SIGKILL);
        }
        assert!(outcome.stopped);
        assert_eq!(
            fs::read_to_string(root.join("saved")).unwrap(),
            "state saved"
        );
        fs::File::open(root.join("lock"))
            .unwrap()
            .try_lock()
            .expect("cleanup must acquire the worker's released lock");
        let worker: i32 = fs::read_to_string(root.join("worker"))
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(
            nix::sys::signal::kill(Pid::from_raw(worker), None),
            Err(Errno::ESRCH),
            "cleanup must wait for descendant termination, not just its state-save marker"
        );
    }

    async fn ready(path: &Path) {
        tokio::time::timeout(Duration::from_secs(5), async {
            while !path.exists() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("fixture must become ready");
    }

    #[tokio::test]
    async fn cancellation_waits_for_the_command_holding_the_deployment_lock() {
        if isolated("cancellation_waits_for_the_command_holding_the_deployment_lock") {
            return;
        }
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let mut unrelated = Command::new("/bin/sleep")
            .arg("10")
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "ci::supervised::tests::command_fixture",
                "--nocapture",
            ])
            .env("NEMOCLAW_STOP_FIXTURE", "parent")
            .env("NEMOCLAW_STOP_ROOT", root);
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            run(
                &mut command,
                Duration::from_secs(5),
                Duration::from_secs(1),
                async { ready(&root.join("ready")).await },
            ),
        )
        .await;
        // Keep the RED run from leaving its fixture behind.
        if result.is_err()
            && let Ok(pid) = fs::read_to_string(root.join("parent"))
        {
            let _ = killpg(Pid::from_raw(pid.parse().unwrap()), Signal::SIGKILL);
        }
        let outcome = result
            .expect("cancellation must stop the case before cleanup")
            .unwrap();
        assert!(outcome.interrupted);
        assert!(
            outcome.stopped,
            "cleanup needs confirmed process completion"
        );
        assert!(
            unrelated.try_wait().unwrap().is_none(),
            "another process group must remain running"
        );
        unrelated.kill().await.unwrap();
        assert_eq!(
            fs::read_to_string(root.join("saved")).unwrap(),
            "state saved"
        );
        fs::File::open(root.join("lock"))
            .unwrap()
            .try_lock()
            .expect("destroy must be able to acquire the deployment lock");
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn an_orphan_that_cannot_finish_keeps_cleanup_disabled() {
        if isolated("an_orphan_that_cannot_finish_keeps_cleanup_disabled") {
            return;
        }
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "ci::supervised::tests::command_fixture",
                "--nocapture",
            ])
            .env("NEMOCLAW_STOP_FIXTURE", "escaped-stubborn-parent")
            .env("NEMOCLAW_STOP_ROOT", root);
        let outcome = run(
            &mut command,
            Duration::from_secs(5),
            Duration::from_millis(50),
            std::future::pending(),
        )
        .await
        .unwrap();
        assert!(
            !outcome.stopped,
            "forced orphan shutdown cannot establish a saved deployment state"
        );
        assert!(outcome.interrupted);
        assert!(
            outcome.terminated,
            "all adopted workers must have exited before owned cleanup"
        );
        let worker: i32 = fs::read_to_string(root.join("worker"))
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(
            nix::sys::signal::kill(Pid::from_raw(worker), None),
            Err(Errno::ESRCH),
            "the forced orphan must exit before the supervisor returns"
        );
    }

    #[tokio::test]
    async fn an_expired_window_never_starts_the_case() {
        if isolated("an_expired_window_never_starts_the_case") {
            return;
        }
        let directory = tempfile::tempdir().unwrap();
        let marker = directory.path().join("started");
        let mut command = Command::new("/usr/bin/touch");
        command.arg(&marker);
        let outcome = run(
            &mut command,
            Duration::ZERO,
            Duration::from_secs(1),
            std::future::pending(),
        )
        .await
        .unwrap();
        assert!(!outcome.started);
        assert!(outcome.stopped);
        assert!(outcome.terminated);
        assert!(outcome.interrupted);
        assert!(!marker.exists());
    }

    #[tokio::test]
    async fn the_execution_deadline_stops_a_case_that_does_not_finish() {
        if isolated("the_execution_deadline_stops_a_case_that_does_not_finish") {
            return;
        }
        let mut command = Command::new("/bin/sleep");
        command.arg("10");
        let outcome = run(
            &mut command,
            Duration::from_millis(50),
            Duration::from_secs(1),
            std::future::pending(),
        )
        .await
        .unwrap();
        assert!(outcome.interrupted);
        assert!(outcome.stopped);
    }

    #[tokio::test]
    async fn forced_shutdown_confirms_exit_without_trusting_deployment_state() {
        if isolated("forced_shutdown_confirms_exit_without_trusting_deployment_state") {
            return;
        }
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "ci::supervised::tests::command_fixture",
                "--nocapture",
            ])
            .env("NEMOCLAW_STOP_FIXTURE", "stubborn")
            .env("NEMOCLAW_STOP_ROOT", root);
        let cancelled = std::cell::Cell::new(None);
        let outcome = run(
            &mut command,
            Duration::from_secs(5),
            Duration::from_millis(50),
            async {
                ready(&root.join("ready")).await;
                cancelled.set(Some(std::time::Instant::now()));
            },
        )
        .await
        .unwrap();
        assert!(
            !outcome.stopped,
            "forced termination cannot prove saved state"
        );
        assert!(outcome.interrupted);
        assert!(
            outcome.terminated,
            "confirmed process exit must permit owned container recovery without trusting saved state"
        );
        assert!(
            cancelled.get().unwrap().elapsed() < Duration::from_millis(750),
            "forced shutdown must not wait out the one-second child-reaping bound"
        );
    }

    #[tokio::test]
    async fn a_completed_command_keeps_its_exit_status() {
        if isolated("a_completed_command_keeps_its_exit_status") {
            return;
        }
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "exit 7"]);
        let outcome = run(
            &mut command,
            Duration::from_secs(5),
            Duration::from_secs(1),
            std::future::pending(),
        )
        .await
        .unwrap();
        assert_eq!(outcome.status.unwrap().code(), Some(7));
        assert!(outcome.stopped);
        assert!(outcome.terminated);
        assert!(!outcome.interrupted);
    }

    #[tokio::test]
    async fn command_fixture() {
        let Ok(mode) = std::env::var("NEMOCLAW_STOP_FIXTURE") else {
            return;
        };
        let root = std::path::PathBuf::from(std::env::var_os("NEMOCLAW_STOP_ROOT").unwrap());
        let mut interrupt =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt()).unwrap();
        if mode == "stubborn" {
            fs::write(root.join("ready"), "").unwrap();
            std::future::pending::<()>().await;
        } else if mode == "parent" || mode.starts_with("escaped-") {
            fs::write(root.join("parent"), std::process::id().to_string()).unwrap();
            let mut command = Command::new(std::env::current_exe().unwrap());
            command
                .args([
                    "--exact",
                    "ci::supervised::tests::command_fixture",
                    "--nocapture",
                ])
                .env(
                    "NEMOCLAW_STOP_FIXTURE",
                    if mode == "escaped-stubborn-parent" {
                        "stubborn"
                    } else if mode == "escaped-parent" {
                        "finishing-worker"
                    } else {
                        "worker"
                    },
                );
            if mode.starts_with("escaped-") {
                command.process_group(0);
            }
            let mut child = command.spawn().unwrap();
            if mode.starts_with("escaped-") {
                fs::write(root.join("worker"), child.id().unwrap().to_string()).unwrap();
                ready(&root.join("ready")).await;
                return;
            }
            tokio::select! { _ = interrupt.recv() => {}, _ = child.wait() => {} }
        } else {
            let lock = fs::File::create(root.join("lock")).unwrap();
            lock.lock().unwrap();
            fs::write(root.join("ready"), "").unwrap();
            if mode != "finishing-worker" {
                interrupt.recv().await;
            }
            // Like OpenTofu, a second interrupt abandons the graceful save.
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(50)) => {},
                _ = interrupt.recv() => return,
            }
            fs::write(root.join("saved"), "state saved").unwrap();
            drop(lock);
        }
    }
}

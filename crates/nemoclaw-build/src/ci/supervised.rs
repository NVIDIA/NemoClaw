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
    pub interrupted: bool,
}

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
            interrupted: true,
        });
    }
    let mut child = command.process_group(0).kill_on_drop(true).spawn()?;
    let pid = Pid::from_raw(
        i32::try_from(child.id().expect("a spawned child has an ID")).map_err(io::Error::other)?,
    );
    let mut group = Group(Some(pid));
    let (mut status, mut interrupted) = tokio::select! {
        result = child.wait() => (Some(result?), false),
        () = tokio::time::sleep(remaining) => (None, true),
        () = interrupted => (None, true),
    };
    // The test's parent can exit while local-exec commands are still saving
    // deployment state. Signal and drain the whole owned group before destroy.
    if interrupted || group.alive()? {
        interrupted = true;
        group.signal(Signal::SIGINT)?;
        let drained = tokio::time::timeout(grace, async {
            if status.is_none() {
                status = Some(child.wait().await?);
            }
            while group.alive()? {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Ok::<_, io::Error>(())
        })
        .await;
        match drained {
            Ok(result) => result?,
            Err(_) => {
                // Forced termination cannot establish that an escaped command
                // saved its state. Keep cleanup disabled and preserve recovery.
                group.signal(Signal::SIGKILL)?;
                let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
                return Ok(Outcome {
                    status,
                    started: true,
                    stopped: false,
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
        interrupted,
    })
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

    #[tokio::test]
    async fn an_expired_window_never_starts_the_case() {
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
        assert!(outcome.interrupted);
        assert!(!marker.exists());
    }

    #[tokio::test]
    async fn the_execution_deadline_stops_a_case_that_does_not_finish() {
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
    async fn forced_shutdown_does_not_authorize_deployment_cleanup() {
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
        let outcome = run(
            &mut command,
            Duration::from_secs(5),
            Duration::from_millis(50),
            async { ready(&root.join("ready")).await },
        )
        .await
        .unwrap();
        assert!(
            !outcome.stopped,
            "forced termination cannot prove saved state"
        );
        assert!(outcome.interrupted);
    }

    #[tokio::test]
    async fn a_completed_command_keeps_its_exit_status() {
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
        } else if mode == "parent" {
            fs::write(root.join("parent"), std::process::id().to_string()).unwrap();
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "ci::supervised::tests::command_fixture",
                    "--nocapture",
                ])
                .env("NEMOCLAW_STOP_FIXTURE", "worker")
                .spawn()
                .unwrap();
            tokio::select! { _ = interrupt.recv() => {}, _ = child.wait() => {} }
        } else {
            let lock = fs::File::create(root.join("lock")).unwrap();
            lock.lock().unwrap();
            fs::write(root.join("ready"), "").unwrap();
            interrupt.recv().await;
            tokio::time::sleep(Duration::from_millis(50)).await;
            fs::write(root.join("saved"), "state saved").unwrap();
            drop(lock);
        }
    }
}

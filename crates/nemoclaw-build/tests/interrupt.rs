// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Stopping a cancelled scenario, against real processes: scripts in the place
//! of the test process and of the `nemoclaw` operation it started.

use nemoclaw_build::ci::interrupt::{self, Outcome};
use std::{
    fs,
    path::PathBuf,
    process::{Child, Command},
    time::{Duration, Instant},
};

/// A driver and its operation, which ends at its first interrupt or never.
struct Scenario {
    directory: tempfile::TempDir,
    driver: Child,
}

impl Scenario {
    fn start(ends: bool) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        fs::write(
            path.join("nemoclaw"),
            r#"trap 'echo interrupt >> "$LOG"; [ -z "$ENDS" ] || exit 130' TERM
sleep 30 &
echo "started $!" >> "$LOG"
while :; do sleep 0.05 & wait $!; done
"#,
        )
        .unwrap();
        fs::write(
            path.join("driver"),
            r#"bash "$FIXTURE/nemoclaw" --progress off --state-dir "$FIXTURE/deployment" apply
echo continued >> "$LOG"
"#,
        )
        .unwrap();
        // Executing a file just written races the forks of parallel tests.
        let driver = Command::new("bash")
            .arg(path.join("driver"))
            .arg("hcl_live::case")
            .env("FIXTURE", path)
            .env("LOG", path.join("log"))
            .env("ENDS", if ends { "1" } else { "" })
            .spawn()
            .unwrap();
        let scenario = Self { directory, driver };
        assert!(
            eventually(|| scenario.log().contains("started")),
            "the operation did not start"
        );
        scenario
    }

    fn state(&self) -> PathBuf {
        self.directory.path().join("deployment")
    }

    fn log(&self) -> String {
        fs::read_to_string(self.directory.path().join("log")).unwrap_or_default()
    }

    fn operation_runs(&self) -> bool {
        let marker = format!("--state-dir {}", self.state().display());
        interrupt::processes()
            .unwrap()
            .iter()
            .any(|process| process.command.contains(&marker))
    }
}

/// Whether `done` holds within a few seconds: ending a process takes a moment.
fn eventually(done: impl Fn() -> bool) -> bool {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !done() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    done()
}

impl Drop for Scenario {
    fn drop(&mut self) {
        let _ = interrupt::stop(Some(self.driver.id()), &self.state(), Duration::ZERO);
        let _ = self.driver.kill();
        let _ = self.driver.wait();
    }
}

/// One interrupt lets OpenTofu save what an apply created. The driver must not
/// reach the scenario's next step. What the operation started is its own to
/// stop, and ends only with an operation that is killed for running on.
#[test]
fn an_operation_gets_one_interrupt_and_is_killed_only_when_it_outlasts_the_wait() {
    for (ends, patience, outcome) in [
        (true, Duration::from_secs(10), Outcome::Stopped),
        (false, Duration::from_secs(1), Outcome::Killed),
    ] {
        let scenario = Scenario::start(ends);
        assert_eq!(
            interrupt::stop(Some(scenario.driver.id()), &scenario.state(), patience),
            Ok(outcome)
        );
        let log = scenario.log();
        assert_eq!(log.matches("interrupt").count(), 1, "{outcome:?}");
        assert!(
            !log.contains("continued"),
            "{outcome:?}: the driver went on"
        );
        assert!(eventually(|| !scenario.operation_runs()), "{outcome:?}");
        let started = log.lines().find_map(|line| line.strip_prefix("started "));
        let child: u32 = started.unwrap().parse().unwrap();
        let listed = || {
            interrupt::processes()
                .unwrap()
                .iter()
                .any(|process| process.pid == child)
        };
        assert!(eventually(|| listed() == ends), "{outcome:?}: its child");
        interrupt::signal("KILL", child);
    }
}

/// A recorded ID that now belongs to another process, and another run's
/// operation, are left alone.
#[test]
fn an_unrelated_process_and_another_runs_operation_are_left_alone() {
    let other = Scenario::start(true);
    let mut unrelated = Command::new("sleep").arg("30").spawn().unwrap();
    let state = tempfile::tempdir().unwrap();
    assert_eq!(
        interrupt::stop(Some(unrelated.id()), state.path(), Duration::ZERO),
        Ok(Outcome::Idle)
    );
    assert!(unrelated.try_wait().unwrap().is_none(), "it was killed");
    assert!(other.operation_runs() && !other.log().contains("interrupt"));
    unrelated.kill().unwrap();
    unrelated.wait().unwrap();
}

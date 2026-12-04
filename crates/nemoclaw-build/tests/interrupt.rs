// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Stopping a cancelled scenario, with real processes in the place of the test
//! process and of the `nemoclaw` operation it started.

use nemoclaw_build::ci::interrupt::{Outcome, processes, signal, stop};
use std::{fs, path::Path, process::Command, time::Duration};

/// As the test process, starts the operation and goes on when it ends. As the
/// operation, starts a child named after this file, logs each interrupt, and
/// ends at one only when `ENDS` is set. All of it ends within a minute.
const FIXTURE: &str = r#"if [ "$1" = hcl_live::case ]; then
  bash "$0" --state-dir "$0.state" apply
  echo continued >> "$0.log"
else
  trap 'echo interrupt >> "$0.log"; [ -z "$ENDS" ] || exit' TERM
  (exec -a "$0.child" sleep 60) &
  while kill -0 $! 2>/dev/null; do wait $!; done
fi
"#;

/// The ID of a process whose command line contains `text`.
fn find(text: &str) -> Option<u32> {
    let table = processes().unwrap();
    let found = table.iter().find(|process| process.command.contains(text));
    found.map(|process| process.pid)
}

/// Whether `holds` turns true within five seconds: a process takes a moment to
/// start or to end.
fn eventually(holds: impl Fn() -> bool) -> bool {
    let waits = (0..100).take_while(|_| !holds());
    waits.for_each(|_| std::thread::sleep(Duration::from_millis(50)));
    holds()
}

/// Only this run's operation is interrupted, and once, so that OpenTofu saves
/// what an apply created. The driver must not reach the scenario's next step.
/// What the operation started is its own to stop, and ends only with an
/// operation that is killed for running on.
#[test]
fn only_this_runs_operation_gets_one_interrupt_and_is_killed_when_it_outlasts_the_wait() {
    for (ends, patience, outcome) in [(true, 10, Outcome::Stopped), (false, 1, Outcome::Killed)] {
        let directory = tempfile::tempdir().unwrap();
        let fixture = directory.path().join("fixture").display().to_string();
        fs::write(&fixture, FIXTURE).unwrap();
        // Run by `bash`: executing a file just written races the forks of parallel tests.
        let mut driver = Command::new("bash")
            .args([fixture.as_str(), "hcl_live::case"])
            .env("ENDS", if ends { "1" } else { "" })
            .spawn()
            .unwrap();
        let child = format!("{fixture}.child");
        assert!(eventually(|| find(&child).is_some()), "no operation");

        // A recorded ID that another process now holds, and another run's state.
        let idle = stop(find(&child), Path::new("/another/run"), Duration::ZERO);
        assert_eq!(idle, Ok(Outcome::Idle), "{outcome:?}: another run");
        let state = format!("{fixture}.state");
        let patience = Duration::from_secs(patience);
        let stopped = stop(Some(driver.id()), Path::new(&state), patience);
        assert_eq!(stopped, Ok(outcome));
        // The driver and the operation are gone, and the child only when killed.
        let left = || [format!("{fixture} "), child.clone()].map(|text| find(&text).is_some());
        assert!(eventually(|| left() == [false, ends]), "{outcome:?}");

        while let Some(pid) = find(&fixture) {
            signal("KILL", pid);
        }
        driver.wait().unwrap();
        // One interrupt, and no next step.
        let log = fs::read_to_string(format!("{fixture}.log")).unwrap();
        assert_eq!(log, "interrupt\n", "{outcome:?}");
    }
}

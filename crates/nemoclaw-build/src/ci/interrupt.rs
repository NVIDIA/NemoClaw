// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Stop what a cancelled live scenario leaves running on a persistent runner:
//! GitHub signals only the cancelled step's shell.

use std::{
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

/// A host process: its ID, its parent's, and its command line.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Process {
    pub pid: u32,
    pub parent: u32,
    pub command: String,
}

/// The host's processes, or `None` when `ps` cannot list them.
pub fn processes() -> Option<Vec<Process>> {
    let output = Command::new("ps")
        // One `-o` per column: procps can read `pid=,ppid=` as one header.
        .args(["-A", "-ww", "-o", "pid=", "-o", "ppid=", "-o", "args="])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    output.status.success().then(|| {
        String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter_map(|line| {
                let mut fields = line.split_whitespace();
                Some(Process {
                    pid: fields.next()?.parse().ok()?,
                    parent: fields.next()?.parse().ok()?,
                    command: fields.collect::<Vec<_>>().join(" "),
                })
            })
            .collect()
    })
}

/// Send a signal, such as `TERM` or `KILL`, to one process.
pub fn signal(name: &str, pid: u32) {
    let _ = Command::new("kill")
        .args(["-s", name, &pid.to_string()])
        .stderr(Stdio::null())
        .status();
}

/// How a scenario's `nemoclaw` operations ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// None was running.
    Idle,
    /// Each ended after one interrupt, so OpenTofu saved its state.
    Stopped,
    /// One outlasted the wait and was killed.
    Killed,
}

/// The processes below `roots`, at any depth.
fn descendants(table: &[Process], roots: &[u32]) -> Vec<u32> {
    let mut found = roots.to_vec();
    let mut next = 0;
    while let Some(&parent) = found.get(next) {
        let children: Vec<u32> = table
            .iter()
            .filter(|process| process.parent == parent && !found.contains(&process.pid))
            .map(|process| process.pid)
            .collect();
        found.extend(children);
        next += 1;
    }
    found.split_off(roots.len())
}

/// Stop one run's scenario before its deployment is destroyed:
///
/// - Kill `case`, the process that ran `hcl_live::case`, and what it started,
///   so that nothing starts the scenario's next operation.
/// - Interrupt each operation, a process whose arguments name `state_dir`,
///   once: `nemoclaw` then lets OpenTofu save what it created, and a second
///   interrupt would end OpenTofu before that.
/// - Kill an operation that outlasts `patience`, with what it started.
pub fn stop(case: Option<u32>, state_dir: &Path, patience: Duration) -> Result<Outcome, String> {
    let list = || processes().ok_or("cannot list the host's processes");
    let marker = format!("--state-dir {}", state_dir.display());
    let marked = |table: &[Process]| -> Vec<Process> {
        let operation = |process: &&Process| process.command.contains(&marker);
        table.iter().filter(operation).cloned().collect()
    };
    let table = list()?;
    // An operation's own children, such as OpenTofu, are its to stop.
    let kept: Vec<u32> = marked(&table).iter().map(|process| process.pid).collect();
    let kept = [kept.clone(), descendants(&table, &kept)].concat();
    // The recorded ID counts only while its process still runs the case.
    let drivers = case
        .filter(|pid| {
            table
                .iter()
                .any(|process| process.pid == *pid && process.command.contains("hcl_live::case"))
        })
        .map(|pid| [vec![pid], descendants(&table, &[pid])].concat())
        .unwrap_or_default();
    for pid in drivers.into_iter().filter(|pid| !kept.contains(pid)) {
        signal("KILL", pid);
    }
    // A driver can have started an operation since the first listing.
    let operations = marked(&list()?);
    if operations.is_empty() {
        return Ok(Outcome::Idle);
    }
    // `nemoclaw` handles SIGTERM as SIGINT, which a background process ignores.
    for operation in &operations {
        signal("TERM", operation.pid);
    }
    let deadline = Instant::now() + patience;
    loop {
        // A failed listing proves nothing ended. An ended process can leave its
        // ID to another, so compare commands too, and not parents: killing its
        // driver gave the operation a new one.
        let table = processes();
        let runs = |operation: &&Process| {
            table.as_ref().is_none_or(|table| {
                table.iter().any(|process| {
                    process.pid == operation.pid && process.command == operation.command
                })
            })
        };
        let running: Vec<u32> = operations.iter().filter(runs).map(|o| o.pid).collect();
        if running.is_empty() {
            return Ok(Outcome::Stopped);
        }
        if Instant::now() >= deadline {
            let below = descendants(&table.unwrap_or_default(), &running);
            for pid in [running, below].concat() {
                signal("KILL", pid);
            }
            return Ok(Outcome::Killed);
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

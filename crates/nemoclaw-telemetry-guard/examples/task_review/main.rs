// SPDX-FileCopyrightText: Copyright (c) 2027 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! One operator-approved task per private socket. Only the trusted controller can write stdin.
#[cfg(unix)]
mod task;

#[cfg(unix)]
use {
    serde_json::Value,
    std::{
        io::{self, BufRead, Read},
        os::unix::fs::MetadataExt,
        path::PathBuf,
        time::Duration,
    },
    task::Task,
    tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{UnixListener, UnixStream},
        sync::mpsc,
        time::{timeout, timeout_at},
    },
};

#[cfg(unix)]
fn record() -> Option<Value> {
    let mut bytes = Vec::new();
    io::stdin()
        .lock()
        .take(4 * 1024 * 1024)
        .read_until(b'\n', &mut bytes)
        .ok()?;
    if bytes.last() != Some(&b'\n') {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

#[cfg(unix)]
async fn review(task: &mut Task, mut stream: UnixStream) -> Option<()> {
    if stream.peer_cred().ok()?.uid() != rustix::process::geteuid().as_raw() {
        return None;
    }
    const MAX: u64 = 5 * 1024 * 1024;
    let mut bytes = Vec::new();
    if (&mut stream)
        .take(MAX + 1)
        .read_to_end(&mut bytes)
        .await
        .ok()? as u64
        > MAX
    {
        return None;
    }
    let code = task.approve(&bytes)?;
    stream
        .write_all(format!(r#"{{"approve":"{code}"}}"#).as_bytes())
        .await
        .ok()
}

#[cfg(unix)]
async fn serve(mut task: Task, listener: UnixListener) -> io::Result<()> {
    // A blocking stdin read must never keep an expired task alive at runtime shutdown.
    let (send, mut observations) = mpsc::channel(1);
    std::thread::spawn(move || {
        while let Some(event) = record() {
            if send.blocking_send(event).is_err() {
                break;
            }
        }
    });
    println!("ready");
    while !task.complete() {
        tokio::select! {
            biased;
            next = observations.recv(), if task.turn().is_some() => {
                let observation = next.ok_or_else(|| io::Error::other("Missing provider observation."))?;
                task.arm(observation).ok_or_else(||io::Error::other("Unexpected provider observation."))?;
                println!("armed");
            }
            peer = listener.accept() => {
                // Serialize compare-and-consume, including duplicates on different connections.
                let (stream, _) = peer?;
                if task.turn().is_some() {
                    continue;
                }
                let result = timeout(Duration::from_secs(3), review(&mut task, stream)).await;
                if let Some(turn) = task.turn() {
                    if !matches!(result, Ok(Some(()))) {
                        return Err(io::Error::other("Approval write failed. Task closed."));
                    }
                    if !task.complete() {
                        println!("observe {turn}");
                    }
                }
            }
        }
    }
    Ok(())
}

#[cfg(unix)]
#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let mut paths = std::env::args_os().skip(1).map(PathBuf::from);
    let (Some(path), None) = (paths.next(), paths.next()) else {
        return Err(io::Error::other("Supply one absolute socket path."));
    };
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::other("Missing directory."))?
        .symlink_metadata()?;
    if !path.is_absolute()
        || !dir.is_dir()
        || dir.uid() != rustix::process::geteuid().as_raw()
        || dir.mode() & 0o077 != 0
    {
        return Err(io::Error::other(
            "Use an absolute socket path in a private directory you own.",
        ));
    }
    let task = record()
        .and_then(Task::new)
        .ok_or_else(|| io::Error::other("Invalid or expired operator task."))?;
    let listener = UnixListener::bind(path)?;
    timeout_at(task.deadline, serve(task, listener))
        .await
        .map_err(|_| io::Error::other("Task expired."))?
}

#[cfg(not(unix))]
fn main() -> Result<(), &'static str> {
    Err("Task review requires a Unix socket.")
}

// SPDX-FileCopyrightText: Copyright (c) 2027 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Review one request at a time in a private operator terminal.

#[cfg(unix)]
use std::{
    io::{self, IsTerminal, Read, Write},
    os::unix::{fs::MetadataExt, net::UnixStream},
    path::PathBuf,
    time::{Duration, Instant},
};

#[cfg(unix)]
fn main() -> io::Result<()> {
    let mut paths = std::env::args_os().skip(1).map(PathBuf::from);
    let (Some(path), None) = (paths.next(), paths.next()) else {
        return Err(io::Error::other("Supply one absolute socket path."));
    };
    if !path.is_absolute() || !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        return Err(io::Error::other(
            "Use an absolute path and a private terminal.",
        ));
    }
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::other("Missing directory."))?;
    let meta = dir.symlink_metadata()?;
    if !meta.is_dir()
        || meta.uid() != rustix::process::geteuid().as_raw()
        || meta.mode() & 0o077 != 0
    {
        return Err(io::Error::other("Use a private directory you own (0700)."));
    }

    // Never unlink or replace an existing socket.
    let listener = std::os::unix::net::UnixListener::bind(path)?;
    writeln!(io::stdout(), "Waiting for review requests.")?;
    loop {
        let (stream, _) = listener.accept()?;
        if review(stream).is_err() {
            writeln!(io::stdout(), "Review failed or expired. Request denied.")?;
        }
    }
}

#[cfg(unix)]
fn challenge(request: &serde_json::Value) -> Option<&str> {
    let code = request["challenge"].as_str()?;
    let target = &request["target"];
    (request["version"] == 1
        && code.len() == 32
        && code
            .bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
        && !request["sandbox_id"].as_str()?.is_empty()
        && matches!(request["purpose"].as_str()?, "inference" | "count_tokens")
        && ["scheme", "host", "method", "path", "query"]
            .iter()
            .all(|key| target[*key].is_string())
        && (1..=65535).contains(&target["port"].as_u64()?)
        && request["headers"]
            .as_array()?
            .iter()
            .all(|h| h["name"].is_string() && h["value"].is_string())
        && request["body"].is_object())
    .then_some(code)
}

#[cfg(unix)]
fn review(mut stream: UnixStream) -> io::Result<()> {
    const MAX: u64 = 5 * 1024 * 1024;
    const BUDGET: Duration = Duration::from_secs(25);
    let start = Instant::now();
    stream.set_read_timeout(Some(BUDGET))?;
    let mut json = String::new();
    (&mut stream).take(MAX + 1).read_to_string(&mut json)?;
    if json.len() as u64 > MAX {
        return Err(io::Error::other("Request too large."));
    }
    let request = serde_json::from_str(&json)?;
    let code = challenge(&request).ok_or_else(|| io::Error::other("Invalid request."))?;

    // Preserve the wire JSON. Escape controls, bidi marks, and all other non-ASCII text.
    let mut display = String::new();
    for c in json.chars() {
        if c.is_ascii_graphic() || c == ' ' {
            display.push(c);
        } else {
            display.extend(c.escape_unicode());
        }
    }
    let mut out = io::stdout().lock();
    writeln!(out, "\n--- Untrusted request ---")?;
    for line in display.as_bytes().chunks(72) {
        out.write_all(b"| ")?;
        out.write_all(line)?;
        writeln!(out)?;
    }
    writeln!(out, "--- End of untrusted request ---")?;
    out.flush()?;

    // Discard typeahead. Read one terminal line without buffering future answers.
    let input = io::stdin();
    rustix::termios::tcflush(&input, rustix::termios::QueueSelector::IFlush)?;
    let prefix = &code[..8];
    write!(
        out,
        "Type {prefix} to approve this request once, or press Enter to deny. "
    )?;
    out.flush()?;
    // Stop waiting for input even if the operator leaves the terminal unattended.
    use rustix::event::{PollFd, PollFlags, Timespec, poll};
    let remaining = Timespec::try_from(BUDGET.saturating_sub(start.elapsed()))
        .map_err(|_| io::Error::other("Invalid timeout."))?;
    let mut fds = [PollFd::new(&input, PollFlags::IN)];
    if poll(&mut fds, Some(&remaining))? == 0 || !fds[0].revents().contains(PollFlags::IN) {
        writeln!(out, "Review expired.")?;
        return Ok(());
    }
    let mut answer = [0_u8; 10];
    let n = rustix::io::read(&input, &mut answer[..])?;
    if start.elapsed() < BUDGET && &answer[..n] == format!("{prefix}\n").as_bytes() {
        write!(stream, r#"{{"approve":"{code}"}}"#)?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn main() -> Result<(), &'static str> {
    Err("Operator review requires a Unix socket.")
}

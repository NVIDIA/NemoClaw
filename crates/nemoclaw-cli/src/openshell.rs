// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::args::Cli;
use std::{ffi::OsString, process::ExitCode, sync::Arc};
#[cfg(unix)]
use std::{
    net::{Ipv4Addr, SocketAddr, TcpStream},
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

/// Replace this process with the bundled OpenShell CLI, so its terminal,
/// signals, output, and exit status are OpenShell's own.
#[cfg_attr(
    not(unix),
    expect(
        unused_variables,
        reason = "OpenShell publishes no Windows CLI to pass args to"
    )
)]
pub(crate) fn run(cli: &Cli, args: &[OsString]) -> ExitCode {
    let error = match crate::deployment::create(
        &cli.state_dir,
        cli.bundle_dir.as_deref(),
        &nemoclaw_sdk::CancellationToken::new(),
        Arc::new(|_| {}),
    ) {
        #[cfg(unix)]
        Ok(deployment) => match deployment.openshell(args) {
            Ok(mut command) => {
                use std::os::unix::process::CommandExt;
                command.exec().to_string()
            }
            Err(error) => error.to_string(),
        },
        #[cfg(not(unix))]
        Ok(_) => "OpenShell publishes no Windows CLI; use NemoClaw inside WSL 2".into(),
        Err(error) => error.to_string(),
    };
    eprintln!("OpenShell failed: {error}");
    ExitCode::FAILURE
}

/// Runs the bundled OpenShell CLI in the foreground and, once `127.0.0.1:port`
/// accepts connections, best-effort opens `url` in the local browser.
#[cfg_attr(
    not(unix),
    expect(
        unused_variables,
        reason = "OpenShell publishes no Windows CLI to pass args to"
    )
)]
pub(crate) fn run_and_open_url(cli: &Cli, args: &[OsString], port: u16, url: &str) -> ExitCode {
    #[cfg(not(unix))]
    {
        eprintln!(
            "OpenShell failed: OpenShell publishes no Windows CLI; use NemoClaw inside WSL 2"
        );
        ExitCode::FAILURE
    }
    #[cfg(unix)]
    {
        let deployment = match crate::deployment::create(
            &cli.state_dir,
            cli.bundle_dir.as_deref(),
            &nemoclaw_sdk::CancellationToken::new(),
            Arc::new(|_| {}),
        ) {
            Ok(deployment) => deployment,
            Err(error) => {
                eprintln!("OpenShell failed: {error}");
                return ExitCode::FAILURE;
            }
        };
        let mut command = match deployment.openshell(args) {
            Ok(command) => command,
            Err(error) => {
                eprintln!("OpenShell failed: {error}");
                return ExitCode::FAILURE;
            }
        };
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                eprintln!("OpenShell failed: {error}");
                return ExitCode::FAILURE;
            }
        };
        let stop = Arc::new(AtomicBool::new(false));
        let stop_opener = stop.clone();
        let url = url.to_owned();
        let opener = std::thread::spawn(move || {
            let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
            let deadline = Instant::now() + Duration::from_secs(10);
            while !stop_opener.load(Ordering::Relaxed) && Instant::now() < deadline {
                if TcpStream::connect_timeout(&addr, Duration::from_millis(100)).is_ok() {
                    open_browser(&url);
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        });
        let status = child.wait();
        stop.store(true, Ordering::Relaxed);
        let _ = opener.join();
        match status {
            Ok(status) if status.success() => ExitCode::SUCCESS,
            Ok(status) => {
                use std::os::unix::process::ExitStatusExt;
                if let Some(signal) = status.signal() {
                    ExitCode::from(128_u8.saturating_add(signal as u8))
                } else {
                    ExitCode::from(status.code().unwrap_or(1) as u8)
                }
            }
            Err(error) => {
                eprintln!("OpenShell failed: {error}");
                ExitCode::FAILURE
            }
        }
    }
}

/// Best-effort local browser open. Skips remote SSH sessions and headless Linux
/// environments without a display server.
#[cfg(unix)]
fn open_browser(url: &str) {
    if std::env::var_os("SSH_CONNECTION").is_some() || std::env::var_os("SSH_TTY").is_some() {
        return;
    }
    #[cfg(target_os = "macos")]
    let opener = Some("open");
    #[cfg(not(target_os = "macos"))]
    let opener = (std::env::var_os("DISPLAY").is_some()
        || std::env::var_os("WAYLAND_DISPLAY").is_some())
    .then_some("xdg-open");

    if let Some(program) = opener {
        let _ = Command::new(program)
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
}

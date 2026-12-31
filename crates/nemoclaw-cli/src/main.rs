// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

mod args;
mod credentials;
mod deployment;
mod diagnostics;
mod dispatch;
mod formatting;
mod io;
mod onboard;
mod openshell;
mod progress;
mod style;
mod telemetry;
use args::Cli;
use clap::Parser;
use nemoclaw_sdk::CancellationToken;
use std::{io::Write, process::ExitCode};

/// Cancels `cancel` at the first interrupt and `force_stop` at the second: the
/// first lets OpenTofu finish the resource operations in progress, the second
/// ends it at once. With `hangups`, a SIGHUP counts as the first but never as
/// the second: when a terminal closes, the kernel and the shell can each send one.
fn interrupts(
    cancel: CancellationToken,
    force_stop: CancellationToken,
    #[cfg_attr(not(unix), allow(unused_variables, reason = "only Unix has SIGHUP"))] hangups: bool,
) -> std::io::Result<impl std::future::Future<Output = ()>> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        // Install both handlers before dispatch can print a prompt. Registration
        // inside the spawned task leaves a window for default signal handling.
        let mut interruption = signal(SignalKind::interrupt())?;
        let mut termination = signal(SignalKind::terminate())?;
        let mut hangup = hangups.then(|| signal(SignalKind::hangup())).transpose()?;
        let mut hung_up = async move || match &mut hangup {
            Some(hangup) => hangup.recv().await,
            None => std::future::pending().await,
        };
        Ok(async move {
            tokio::select! {_=interruption.recv()=>{},_=termination.recv()=>{},_=hung_up()=>{}}
            cancel.cancel();
            tokio::select! {_=interruption.recv()=>{},_=termination.recv()=>{}}
            force_stop.cancel();
        })
    }
    #[cfg(not(unix))]
    {
        Ok(async move {
            for token in [cancel, force_stop] {
                let _ = tokio::signal::ctrl_c().await;
                token.cancel();
            }
        })
    }
}

/// Whether this process started with SIGHUP ignored, as `nohup` starts a command
/// that must outlive its terminal. Handling the signal would undo that. A child
/// inherits it, so a shell that hangs itself up succeeds only when it is ignored.
/// Call this before handling SIGHUP, which a child does not inherit.
fn ignores_hangups() -> bool {
    cfg!(unix)
        && std::process::Command::new("/bin/sh")
            .args(["-c", "kill -s HUP $$"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
}

fn main() -> ExitCode {
    let runtime = match tokio::runtime::Runtime::new() {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("Cannot start command: {error}");
            return ExitCode::FAILURE;
        }
    };
    let outcome = runtime.block_on(run());
    // Tokio stdin uses an uncancellable blocking read. All operation/state cleanup
    // and terminal restoration have finished; do not wait for more input to exit.
    runtime.shutdown_background();
    outcome
}

async fn run() -> ExitCode {
    let cli = Cli::parse();
    if let Err(error) = cli.check() {
        error.exit();
    }
    if let args::Command::OpenShell { args } = &cli.command {
        return openshell::run(&cli, args);
    }
    if let args::Command::Diagnostics { output } = &cli.command {
        return match diagnostics::archive(&cli.state_dir, output) {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                let _ = writeln!(
                    std::io::stderr(),
                    "Cannot archive setup diagnostics: {error}"
                );
                ExitCode::FAILURE
            }
        };
    }
    let setup = diagnostics::Capture::new(&cli);
    let started = std::time::Instant::now();
    let label = telemetry::gate::check();
    let operation = match &cli.command {
        args::Command::Apply { .. } => Some(telemetry::record::Operation::Apply),
        args::Command::Destroy { .. } => Some(telemetry::record::Operation::Destroy),
        args::Command::Onboard { .. } => Some(telemetry::record::Operation::Onboard),
        _ => None,
    };
    let output_format = cli.command.output_format();
    let context = formatting::RenderContext::new(&cli);
    let (cancel, force_stop) = (CancellationToken::new(), CancellationToken::new());
    let interruption = match interrupts(cancel.clone(), force_stop.clone(), !ignores_hangups()) {
        Ok(interruption) => interruption,
        Err(error) => {
            return report_error(&error, output_format, &context);
        }
    };
    let signals = tokio::spawn(interruption);
    if matches!(&cli.command, args::Command::Onboard { .. }) {
        let code = onboard::run(cli, &cancel, &force_stop, label).await;
        signals.abort();
        return code;
    }
    // An HCL export's output is the project's directory, which it writes
    // itself; only YAML goes to the output file.
    let output_path = match &cli.command {
        args::Command::Export {
            format: args::ExportFormat::Yaml,
            output,
            ..
        } => output.clone(),
        _ => None,
    };
    let mut reporter = progress::Reporter::new(cli.progress, cli.verbose, context.header());
    let stage = telemetry::Stage::default();
    let mut document = None;
    let result = dispatch::run(
        cli,
        tokio::io::stdin(),
        &cancel,
        &force_stop,
        setup.watch(stage.watch(context.progress(reporter.callback()))),
        &mut document,
    )
    .await;
    reporter.finish();
    signals.abort();
    // Stopped by an interrupt, a termination signal, or a hangup.
    let stopped = cancel.is_cancelled();
    let ended = operation.and_then(|operation| match &result {
        Ok(dispatch::CommandResult::Operation(result)) => {
            Some(telemetry::succeeded(operation, &result.changes))
        }
        Ok(dispatch::CommandResult::Authored { path: Some(_), .. }) => {
            Some(telemetry::succeeded(operation, &[]))
        }
        Ok(_) => None,
        // `onboard` sends a record only when it writes the configuration.
        Err(_) if operation == telemetry::record::Operation::Onboard => None,
        Err(error) => {
            Some(stage.failed(stopped || formatting::error_exit_code(error.as_ref()) == 130))
        }
    });
    let duration = started.elapsed();
    if let Err(error) = &result {
        setup.save(error.as_ref());
    }
    let code = match result {
        Ok(result) => {
            match formatting::render(result, output_format, &context).and_then(|output| {
                io::write_output(
                    output_path.as_deref(),
                    output.as_bytes(),
                    std::io::stdout().lock(),
                )?;
                Ok(())
            }) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    // Output may already contain a partial result. Do not append another JSON value.
                    let _ = writeln!(
                        std::io::stderr().lock(),
                        "{}",
                        formatting::render_output_error(error.as_ref(), &context).trim_end()
                    );
                    ExitCode::FAILURE
                }
            }
        }
        Err(error) => report_error(error.as_ref(), output_format, &context),
    };
    // After the output is written; the send gives up within its time limit.
    if let Some((operation, ended)) = operation.zip(ended) {
        telemetry::report(label, operation, ended, duration, document.as_ref()).await;
    }
    code
}

fn report_error(
    error: &(dyn std::error::Error + 'static),
    format: args::OutputFormat,
    context: &formatting::RenderContext,
) -> ExitCode {
    let rendered = formatting::render_error(error, format, context);
    let written = match format {
        args::OutputFormat::Json => writeln!(std::io::stdout().lock(), "{}", rendered.trim_end()),
        args::OutputFormat::Text => writeln!(std::io::stderr().lock(), "{}", rendered.trim_end()),
    };
    if written.is_err() {
        return ExitCode::FAILURE;
    }
    ExitCode::from(formatting::error_exit_code(error))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use nix::sys::signal::{Signal, raise};
    use std::time::Duration;

    #[tokio::test]
    async fn only_an_interrupt_or_termination_after_a_hangup_forces_a_stop() {
        let (cancel, force_stop) = (CancellationToken::new(), CancellationToken::new());
        let handled = tokio::spawn(interrupts(cancel.clone(), force_stop.clone(), true).unwrap());
        raise(Signal::SIGHUP).unwrap();
        tokio::time::timeout(Duration::from_secs(5), cancel.cancelled())
            .await
            .expect("a hangup interrupts the operation");
        raise(Signal::SIGHUP).unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(!force_stop.is_cancelled(), "a second hangup forced a stop");
        raise(Signal::SIGTERM).unwrap();
        tokio::time::timeout(Duration::from_secs(5), force_stop.cancelled())
            .await
            .expect("a termination signal after a hangup forces a stop");
        handled.await.unwrap();
    }
}

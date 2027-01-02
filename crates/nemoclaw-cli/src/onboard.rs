// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Orchestrates `nemoclaw onboard`, continuing from the saved YAML through
//! `plan`, confirmation, and `apply` unless `--write-only` is passed.

use crate::{
    args::{Cli, Command, OutputFormat},
    credentials::{self, TransientSecrets},
    deployment::create as deployment,
    diagnostics,
    dispatch::CommandResult,
    formatting::{self, RenderContext, terminal_text},
    io::document,
    progress, telemetry,
};
use nemoclaw_sdk::{
    CancellationToken, Error, OperationResult, Progress, Secrets, SignIn, config::Document,
};
use std::{
    ffi::OsString,
    future::Future,
    io::{IsTerminal, Write},
    path::Path,
    process::ExitCode,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, Lines};

pub(crate) trait Executor {
    fn plan(
        &mut self,
        document: &Document,
        secrets: Arc<dyn Secrets>,
        progress: Arc<dyn Fn(Progress) + Send + Sync>,
        cancel: &CancellationToken,
    ) -> impl Future<Output = Result<OperationResult, Box<dyn std::error::Error>>>;

    fn apply(
        &mut self,
        document: &Document,
        secrets: Arc<dyn Secrets>,
        progress: Arc<dyn Fn(Progress) + Send + Sync>,
        cancel: &CancellationToken,
    ) -> impl Future<Output = Result<OperationResult, Box<dyn std::error::Error>>>;
}

struct LiveExecutor<'a> {
    state_dir: &'a Path,
    bundle_dir: Option<&'a Path>,
    force_stop: &'a CancellationToken,
}

impl Executor for LiveExecutor<'_> {
    async fn plan(
        &mut self,
        document: &Document,
        secrets: Arc<dyn Secrets>,
        progress: Arc<dyn Fn(Progress) + Send + Sync>,
        cancel: &CancellationToken,
    ) -> Result<OperationResult, Box<dyn std::error::Error>> {
        let deployment = deployment(self.state_dir, self.bundle_dir, self.force_stop, progress)?
            .with_secrets(secrets);
        Ok(deployment.plan(document, cancel).await?)
    }

    async fn apply(
        &mut self,
        document: &Document,
        secrets: Arc<dyn Secrets>,
        progress: Arc<dyn Fn(Progress) + Send + Sync>,
        cancel: &CancellationToken,
    ) -> Result<OperationResult, Box<dyn std::error::Error>> {
        let deployment = deployment(self.state_dir, self.bundle_dir, self.force_stop, progress)?
            .with_secrets(secrets);
        Ok(deployment.apply(document, cancel).await?)
    }
}

pub(crate) struct LaunchOpenShell {
    pub(crate) args: Vec<OsString>,
    pub(crate) open_url: Option<(u16, String)>,
}

pub(crate) struct ContinuationOutcome {
    pub(crate) exit_code: ExitCode,
    pub(crate) apply_telemetry: Option<(telemetry::Ended, Duration)>,
    pub(crate) launch_openshell: Option<LaunchOpenShell>,
}

/// Runs `nemoclaw onboard` end to end, sending telemetry when YAML is saved
/// and again if the user continues into `apply`.
pub(crate) async fn run(
    cli: Cli,
    cancel: &CancellationToken,
    force_stop: &CancellationToken,
    label: Option<String>,
) -> ExitCode {
    let started = Instant::now();
    let onboard_context = RenderContext::new(&cli);
    let Command::Onboard {
        ref file,
        ref output,
        write_only,
        ..
    } = cli.command
    else {
        unreachable!("onboard::run handles only Command::Onboard");
    };
    let notice = onboard_context.existing_deployment_notice(file.as_deref(), output, write_only);
    let source = file.as_deref().map_or(
        nemoclaw_onboarding::Source::Defaults,
        nemoclaw_onboarding::Source::Template,
    );
    let saved = match nemoclaw_onboarding::author(
        source,
        output,
        true,
        cli.command.express_mode(),
        cancel,
        option_env!("NEMOCLAW_BUNDLE_VERSION"),
        notice,
    )
    .await
    {
        Ok(saved) => saved,
        Err(error) => {
            let rendered =
                formatting::render_error(error.as_ref(), OutputFormat::Text, &onboard_context);
            let _ = writeln!(std::io::stderr().lock(), "{}", rendered.trim_end());
            return ExitCode::from(formatting::error_exit_code(error.as_ref()));
        }
    };
    if !saved {
        return ExitCode::SUCCESS;
    }

    let doc = match document(output, tokio::io::empty(), cancel).await {
        Ok(doc) => doc,
        Err(error) => {
            let rendered =
                formatting::render_error(error.as_ref(), OutputFormat::Text, &onboard_context);
            let _ = writeln!(std::io::stderr().lock(), "{}", rendered.trim_end());
            return ExitCode::from(formatting::error_exit_code(error.as_ref()));
        }
    };
    let onboard_duration = started.elapsed();

    if write_only {
        let result = CommandResult::Authored {
            path: Some(output.clone()),
        };
        let code = match formatting::render(result, OutputFormat::Text, &onboard_context) {
            Ok(rendered) => {
                if write!(std::io::stdout().lock(), "{rendered}").is_ok() {
                    ExitCode::SUCCESS
                } else {
                    ExitCode::FAILURE
                }
            }
            Err(error) => {
                let _ = writeln!(
                    std::io::stderr().lock(),
                    "{}",
                    formatting::render_output_error(error.as_ref(), &onboard_context).trim_end()
                );
                ExitCode::FAILURE
            }
        };
        telemetry::report(
            label,
            telemetry::record::Operation::Onboard,
            telemetry::succeeded(telemetry::record::Operation::Onboard, &[]),
            onboard_duration,
            Some(&doc),
        )
        .await;
        return code;
    }

    let mut lines = tokio::io::BufReader::new(tokio::io::stdin()).lines();
    let mut executor = LiveExecutor {
        state_dir: &cli.state_dir,
        bundle_dir: cli.bundle_dir.as_deref(),
        force_stop,
    };
    let outcome = continue_after_save(
        &cli,
        output,
        &doc,
        &mut lines,
        &mut std::io::stdout(),
        &mut std::io::stderr(),
        cancel,
        &mut executor,
    )
    .await;

    telemetry::report(
        label.clone(),
        telemetry::record::Operation::Onboard,
        telemetry::succeeded(telemetry::record::Operation::Onboard, &[]),
        onboard_duration,
        Some(&doc),
    )
    .await;
    if let Some((ended, duration)) = outcome.apply_telemetry {
        telemetry::report(
            label,
            telemetry::record::Operation::Apply,
            ended,
            duration,
            Some(&doc),
        )
        .await;
    }
    if let Some(launch) = outcome.launch_openshell {
        return match launch.open_url {
            Some((port, url)) => crate::openshell::run_and_open_url(&cli, &launch.args, port, &url),
            None => crate::openshell::run(&cli, &launch.args),
        };
    }
    outcome.exit_code
}

/// Runs `plan`, asks for confirmation, and optionally runs `apply` for the
/// YAML already saved at `output_path`.
#[expect(
    clippy::too_many_arguments,
    reason = "injectable I/O and executor keep the multi-phase CLI flow unit-testable"
)]
pub(crate) async fn continue_after_save<R: AsyncBufRead + Unpin>(
    cli: &Cli,
    output_path: &Path,
    document: &Document,
    lines: &mut Lines<R>,
    stdout: &mut impl Write,
    stderr: &mut impl Write,
    cancel: &CancellationToken,
    executor: &mut impl Executor,
) -> ContinuationOutcome {
    let mut secrets = TransientSecrets::default();

    // Phase 1: Plan
    let plan_context = RenderContext::for_onboard(
        cli,
        "Plan",
        output_path.to_path_buf(),
        document.metadata.name.clone(),
    );
    let plan_setup = diagnostics::Capture::for_operation("plan", &cli.state_dir);
    let mut plan_reporter = progress::Reporter::new_embedded(cli.progress, cli.verbose);

    let plan_secrets = match credentials::fulfill_into(
        &mut secrets,
        document,
        document.plan_credential_names(),
        false,
        true,
        "  ",
        lines,
        stderr,
        cancel,
    )
    .await
    {
        Ok(resolved) => resolved,
        Err(error) => {
            plan_reporter.finish();
            plan_setup.save(error.as_ref());
            write_saved_failure(stderr, error.as_ref(), &plan_context, output_path, "plan");
            return ContinuationOutcome {
                exit_code: ExitCode::from(formatting::error_exit_code(error.as_ref())),
                apply_telemetry: None,
                launch_openshell: None,
            };
        }
    };

    let plan_progress = plan_setup.watch(plan_context.progress(plan_reporter.callback()));
    let plan_result = executor
        .plan(document, plan_secrets, plan_progress, cancel)
        .await;
    plan_reporter.finish();

    let plan_result = match plan_result {
        Ok(result) => result,
        Err(error) => {
            plan_setup.save(error.as_ref());
            write_saved_failure(stderr, error.as_ref(), &plan_context, output_path, "plan");
            return ContinuationOutcome {
                exit_code: ExitCode::from(formatting::error_exit_code(error.as_ref())),
                apply_telemetry: None,
                launch_openshell: None,
            };
        }
    };

    if let Err(error) = formatting::render(
        CommandResult::Operation(Box::new(plan_result)),
        OutputFormat::Text,
        &plan_context,
    )
    .and_then(|rendered| {
        stdout.write_all(rendered.as_bytes())?;
        stdout.flush()?;
        Ok(())
    }) {
        let _ = writeln!(
            stderr,
            "{}",
            formatting::render_output_error(error.as_ref(), &plan_context).trim_end()
        );
        return ContinuationOutcome {
            exit_code: ExitCode::FAILURE,
            apply_telemetry: None,
            launch_openshell: None,
        };
    }

    // Do not offer apply when placeholder images remain in the saved file.
    if let Some(placeholders) = document.placeholder_images() {
        let _ = writeln!(
            stderr,
            "\n  Cannot launch yet: {placeholders}\n  Configuration remains saved at {}.\n  Update the file and run:\n    {}",
            terminal_text(&output_path.display().to_string()),
            plan_context.follow_up_command("apply", Some(output_path)),
        );
        return ContinuationOutcome {
            exit_code: ExitCode::SUCCESS,
            apply_telemetry: None,
            launch_openshell: None,
        };
    }

    // Phase 2: Confirm apply
    match confirm_prompt(
        &format!("Launch {} now?", terminal_text(&document.metadata.name)),
        lines,
        stderr,
        cancel,
    )
    .await
    {
        Ok(true) => {}
        Ok(false) => {
            let _ = writeln!(
                stdout,
                "  ◇ Saved     {}\n    Run when ready: {}",
                terminal_text(&output_path.display().to_string()),
                plan_context.follow_up_command("apply", Some(output_path)),
            );
            return ContinuationOutcome {
                exit_code: ExitCode::SUCCESS,
                apply_telemetry: None,
                launch_openshell: None,
            };
        }
        Err(error) => {
            let _ = writeln!(
                stderr,
                "\n  Launch skipped. Configuration remains saved at {}.\n  Run when ready:\n    {}",
                terminal_text(&output_path.display().to_string()),
                plan_context.follow_up_command("apply", Some(output_path)),
            );
            return ContinuationOutcome {
                exit_code: ExitCode::from(formatting::error_exit_code(error.as_ref())),
                apply_telemetry: None,
                launch_openshell: None,
            };
        }
    }

    // Phase 3: Apply
    let apply_started = Instant::now();
    let apply_context = RenderContext::for_onboard(
        cli,
        "Apply",
        output_path.to_path_buf(),
        document.metadata.name.clone(),
    );
    let apply_setup = diagnostics::Capture::for_operation("apply", &cli.state_dir);
    let apply_stage = telemetry::Stage::default();
    let mut apply_reporter = progress::Reporter::new_embedded(cli.progress, cli.verbose);

    let apply_secrets = match credentials::fulfill_into(
        &mut secrets,
        document,
        document.credential_names(),
        false,
        true,
        "  ",
        lines,
        stderr,
        cancel,
    )
    .await
    {
        Ok(resolved) => resolved,
        Err(error) => {
            apply_reporter.finish();
            apply_setup.save(error.as_ref());
            write_saved_failure(stderr, error.as_ref(), &apply_context, output_path, "apply");
            let stopped =
                cancel.is_cancelled() || formatting::error_exit_code(error.as_ref()) == 130;
            return ContinuationOutcome {
                exit_code: ExitCode::from(formatting::error_exit_code(error.as_ref())),
                apply_telemetry: Some((apply_stage.failed(stopped), apply_started.elapsed())),
                launch_openshell: None,
            };
        }
    };

    let apply_progress =
        apply_setup.watch(apply_stage.watch(apply_context.progress(apply_reporter.callback())));
    let apply_result = executor
        .apply(document, apply_secrets, apply_progress, cancel)
        .await;
    apply_reporter.finish();

    match apply_result {
        Ok(result) => {
            let ended = telemetry::succeeded(telemetry::record::Operation::Apply, &result.changes);
            let choices =
                interactive_launch_choices(&document.metadata.name, &result, &apply_context);
            let rendered_summary = if cli.verbose || choices.is_empty() {
                formatting::render(
                    CommandResult::Operation(Box::new(result.clone())),
                    OutputFormat::Text,
                    &apply_context,
                )
            } else {
                Ok(formatting::render_onboard_apply_summary(
                    &document.metadata.name,
                    &result,
                    output_path,
                    &apply_context,
                ))
            };
            let exit_code = match rendered_summary {
                Ok(rendered) => {
                    if write!(stdout, "{rendered}").is_ok() && stdout.flush().is_ok() {
                        ExitCode::SUCCESS
                    } else {
                        ExitCode::FAILURE
                    }
                }
                Err(error) => {
                    let _ = writeln!(
                        stderr,
                        "{}",
                        formatting::render_output_error(error.as_ref(), &apply_context).trim_end()
                    );
                    ExitCode::FAILURE
                }
            };
            let launch_openshell = if exit_code == ExitCode::SUCCESS && !choices.is_empty() {
                let picked =
                    select_launch_choice(&document.metadata.name, &choices, lines, stderr, cancel)
                        .await;
                match picked {
                    Some(LaunchAction::OpenShell {
                        open_url: Some((port, _)),
                        forward_later: Some(later),
                        ..
                    }) if local_port_in_use(port) => {
                        let _ = writeln!(
                            stderr,
                            "  Port {port} on this machine is already in use, so the dashboard can't be forwarded. Stop the program using it (for example a NemoClaw Classic gateway on 18789), then run:\n    {later}"
                        );
                        let commands = formatting::render_onboard_access_commands(
                            &document.metadata.name,
                            &result,
                            &apply_context,
                        );
                        let _ = write!(stdout, "{commands}");
                        let _ = stdout.flush();
                        // The deployment is running; only the forward was skipped.
                        return ContinuationOutcome {
                            exit_code: ExitCode::SUCCESS,
                            apply_telemetry: Some((ended, apply_started.elapsed())),
                            launch_openshell: None,
                        };
                    }
                    Some(LaunchAction::OpenShell {
                        notice,
                        args,
                        open_url,
                        ..
                    }) => {
                        let _ = writeln!(stdout, "{notice}");
                        let _ = stdout.flush();
                        Some(LaunchOpenShell { args, open_url })
                    }
                    Some(LaunchAction::ExitAndShowCommands) | None => {
                        let commands = formatting::render_onboard_access_commands(
                            &document.metadata.name,
                            &result,
                            &apply_context,
                        );
                        let _ = write!(stdout, "{commands}");
                        let _ = stdout.flush();
                        None
                    }
                }
            } else {
                None
            };
            ContinuationOutcome {
                exit_code,
                apply_telemetry: Some((ended, apply_started.elapsed())),
                launch_openshell,
            }
        }
        Err(error) => {
            apply_setup.save(error.as_ref());
            write_saved_failure(stderr, error.as_ref(), &apply_context, output_path, "apply");
            let stopped =
                cancel.is_cancelled() || formatting::error_exit_code(error.as_ref()) == 130;
            ContinuationOutcome {
                exit_code: ExitCode::from(formatting::error_exit_code(error.as_ref())),
                apply_telemetry: Some((apply_stage.failed(stopped), apply_started.elapsed())),
                launch_openshell: None,
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct LaunchChoice {
    label: String,
    detail: String,
    action: LaunchAction,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum LaunchAction {
    OpenShell {
        notice: String,
        args: Vec<OsString>,
        open_url: Option<(u16, String)>,
        /// For a dashboard, the forward command to run once its local port is free.
        forward_later: Option<String>,
    },
    ExitAndShowCommands,
}

/// Builds the post-apply interactive launch menu (terminal UI, web dashboard
/// forward, and exit-with-commands) when bundled OpenShell access is available.
fn interactive_launch_choices(
    name: &str,
    result: &OperationResult,
    context: &RenderContext,
) -> Vec<LaunchChoice> {
    if result
        .connection
        .as_ref()
        .and_then(|connection| connection.openshell_cli_unavailable.as_deref())
        .is_some()
    {
        return Vec::new();
    }
    let name = terminal_text(name);
    let mut choices = Vec::new();
    for access in result
        .interfaces
        .iter()
        .filter(|access| access.terminal.is_some() && access.sign_in == SignIn::TerminalCommand)
    {
        let Some(command) = access.terminal.as_deref() else {
            continue;
        };
        let mut args: Vec<OsString> = vec![
            "sandbox".into(),
            "exec".into(),
            "-n".into(),
            access.sandbox.clone().into(),
            "--tty".into(),
            "--".into(),
        ];
        args.extend(command.split_whitespace().map(OsString::from));
        choices.push(LaunchChoice {
            label: "Open terminal UI".into(),
            detail: format!("Chat with {name} in this terminal"),
            action: LaunchAction::OpenShell {
                notice: format!("  ◇ Next      Opening {name} terminal UI (Ctrl+D to exit)"),
                args,
                open_url: None,
                forward_later: None,
            },
        });
    }
    for access in result
        .interfaces
        .iter()
        .filter(|access| access.port.is_some() && access.interface != "terminal")
    {
        let Some(port) = access.port else {
            continue;
        };
        let sandbox = terminal_text(&access.sandbox);
        let args: Vec<OsString> = vec![
            "forward".into(),
            "service".into(),
            access.sandbox.clone().into(),
            "--target-port".into(),
            port.to_string().into(),
            "--local".into(),
            format!("127.0.0.1:{port}").into(),
        ];
        let url = format!("http://127.0.0.1:{port}");
        let mut notice = format!("  ◇ Next      Opening web dashboard at {url} (Ctrl+C to stop)");
        let osh = terminal_text(&format!(
            "{} --",
            context
                .follow_up_command("osh", None)
                .trim_end_matches(" -")
        ));
        let forward_later = format!(
            "{osh} forward service {sandbox} --target-port {port} --local 127.0.0.1:{port}"
        );
        if let Some(path) = &access.token_path {
            notice.push_str(&format!(
                "\n    Token:    {osh} sandbox exec -n {sandbox} --no-tty -- cat {}\n    Sign in:  open {url}/#token=TOKEN",
                terminal_text(path),
            ));
        }
        // Choosing it then says how to free the port and open it later.
        let detail = if local_port_in_use(port) {
            format!("Port {port} is in use on this machine; shows how to open the dashboard later")
        } else {
            format!("Open {url} in your browser (Ctrl+C to stop)")
        };
        choices.push(LaunchChoice {
            label: "Start web dashboard".into(),
            detail,
            action: LaunchAction::OpenShell {
                notice,
                args,
                open_url: Some((port, url)),
                forward_later: Some(forward_later),
            },
        });
    }
    if choices.is_empty() {
        return Vec::new();
    }
    choices.push(LaunchChoice {
        label: "Exit and show commands".into(),
        detail: "Print the terminal, dashboard, and shell commands for later".into(),
        action: LaunchAction::ExitAndShowCommands,
    });
    choices
}

/// Whether something on this machine already serves or holds
/// `127.0.0.1:port`, so a browser there would reach it instead of a forward.
/// A port this can't check, such as a privileged one, counts as free and is
/// left to the forward to report.
fn local_port_in_use(port: u16) -> bool {
    let address = std::net::SocketAddr::from((std::net::Ipv4Addr::LOCALHOST, port));
    match std::net::TcpListener::bind(address) {
        Err(error) => error.kind() == std::io::ErrorKind::AddrInUse,
        // Binding loopback can succeed beside a listener on every address,
        // which would still answer a connection to loopback.
        Ok(listener) => {
            drop(listener);
            std::net::TcpStream::connect_timeout(&address, Duration::from_millis(200)).is_ok()
        }
    }
}

/// Interactive inline selector matching the onboarding rail style when attached
/// to a terminal, falling back to numbered line input in non-TTY tests.
async fn select_launch_choice<R: AsyncBufRead + Unpin>(
    name: &str,
    choices: &[LaunchChoice],
    lines: &mut Lines<R>,
    prompts: &mut impl Write,
    cancel: &CancellationToken,
) -> Option<LaunchAction> {
    if cancel.is_cancelled() || choices.is_empty() {
        return None;
    }
    if std::io::stdin().is_terminal() && std::io::stderr().is_terminal() {
        let options: Vec<nemoclaw_onboarding::SelectOption> = choices
            .iter()
            .map(|choice| nemoclaw_onboarding::SelectOption {
                label: choice.label.clone(),
                detail: choice.detail.clone(),
            })
            .collect();
        let prompt = format!("How would you like to use {}?", terminal_text(name));
        return match nemoclaw_onboarding::select_inline(&prompt, &options, cancel) {
            Ok(nemoclaw_onboarding::SelectOutcome::Selected(index)) => {
                choices.get(index).map(|choice| choice.action.clone())
            }
            Ok(nemoclaw_onboarding::SelectOutcome::Escaped) | Err(_) => {
                Some(LaunchAction::ExitAndShowCommands)
            }
            Ok(nemoclaw_onboarding::SelectOutcome::Cancelled) => None,
        };
    }
    let _ = writeln!(
        prompts,
        "  │\n  ● How would you like to use {}?",
        terminal_text(name)
    );
    for (index, choice) in choices.iter().enumerate() {
        let _ = writeln!(
            prompts,
            "    {}  {} — {}",
            index + 1,
            choice.label,
            choice.detail
        );
    }
    read_launch_choice(choices, lines, prompts, cancel).await
}

/// Reads launch-menu answers from `lines` until the reader yields a blank
/// line (the exit choice), a valid number, EOF, or cancellation. Invalid
/// input re-prompts instead of ending onboarding, which the caller treats
/// like a deliberate exit. Kept separate from the terminal check in
/// `select_launch_choice` so the non-terminal path is testable without a
/// terminal.
async fn read_launch_choice<R: AsyncBufRead + Unpin>(
    choices: &[LaunchChoice],
    lines: &mut Lines<R>,
    prompts: &mut impl Write,
    cancel: &CancellationToken,
) -> Option<LaunchAction> {
    loop {
        let _ = write!(prompts, "  Choose [1-{}]: ", choices.len());
        let _ = prompts.flush();
        let line = tokio::select! {
            biased;
            () = cancel.cancelled() => return None,
            line = lines.next_line() => line.ok().flatten(),
        };
        let line = line?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return Some(LaunchAction::ExitAndShowCommands);
        }
        if let Some(index) = trimmed
            .parse::<usize>()
            .ok()
            .and_then(|index| index.checked_sub(1))
            .and_then(|index| choices.get(index))
        {
            return Some(index.action.clone());
        }
        let _ = writeln!(prompts, "  Enter a number from 1 to {}.", choices.len());
    }
}

fn write_saved_failure(
    stderr: &mut impl Write,
    error: &(dyn std::error::Error + 'static),
    context: &RenderContext,
    output_path: &Path,
    retry_operation: &str,
) {
    let rendered = formatting::render_error(error, OutputFormat::Text, context);
    if context.is_concise() {
        let _ = writeln!(stderr, "{}", rendered.trim_end());
    } else {
        let _ = writeln!(
            stderr,
            "{}\n\nConfiguration remains saved at {}.\nRetry with:\n  {}",
            rendered.trim_end(),
            terminal_text(&output_path.display().to_string()),
            context.retry_command(error, retry_operation, Some(output_path)),
        );
    }
}

async fn confirm_prompt<R: AsyncBufRead + Unpin>(
    prompt: &str,
    lines: &mut Lines<R>,
    prompts: &mut impl Write,
    cancel: &CancellationToken,
) -> Result<bool, Box<dyn std::error::Error>> {
    if cancel.is_cancelled() {
        return Err(Error::Cancelled.into());
    }
    write!(prompts, "  │\n  ● {prompt} [y/N]: ")?;
    prompts.flush()?;
    let line = tokio::select! {
        biased;
        () = cancel.cancelled() => return Err(Error::Cancelled.into()),
        line = lines.next_line() => line?,
    };
    let Some(answer) = line else {
        return Ok(false);
    };
    Ok(matches!(
        answer.trim().to_ascii_lowercase().as_str(),
        "y" | "yes"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    use nemoclaw_sdk::{Change, Outcome};

    struct FakeExecutor {
        plan_result: Option<Result<OperationResult, String>>,
        plan_error: Option<Error>,
        apply_result: Option<Result<OperationResult, String>>,
        plan_calls: usize,
        apply_calls: usize,
        apply_mutated: bool,
        seen_apply_secret: Option<String>,
        check_secret_name: Option<String>,
    }

    impl FakeExecutor {
        fn succeeding() -> Self {
            Self {
                plan_result: Some(Ok(planned_result())),
                plan_error: None,
                apply_result: Some(Ok(applied_result())),
                plan_calls: 0,
                apply_calls: 0,
                apply_mutated: false,
                seen_apply_secret: None,
                check_secret_name: None,
            }
        }
    }

    impl Executor for FakeExecutor {
        async fn plan(
            &mut self,
            _document: &Document,
            _secrets: Arc<dyn Secrets>,
            progress: Arc<dyn Fn(Progress) + Send + Sync>,
            _cancel: &CancellationToken,
        ) -> Result<OperationResult, Box<dyn std::error::Error>> {
            self.plan_calls += 1;
            progress(Progress::Planning);
            if let Some(error) = self.plan_error.take() {
                return Err(error.into());
            }
            match self.plan_result.take().unwrap() {
                Ok(result) => Ok(result),
                Err(message) => Err(message.into()),
            }
        }

        async fn apply(
            &mut self,
            _document: &Document,
            secrets: Arc<dyn Secrets>,
            progress: Arc<dyn Fn(Progress) + Send + Sync>,
            _cancel: &CancellationToken,
        ) -> Result<OperationResult, Box<dyn std::error::Error>> {
            self.apply_calls += 1;
            progress(Progress::Applying);
            if self.apply_mutated {
                progress(Progress::MutationStarted);
            }
            if let Some(name) = &self.check_secret_name {
                self.seen_apply_secret = secrets.resolve(name).ok();
            }
            match self.apply_result.take().unwrap() {
                Ok(result) => Ok(result),
                Err(message) => Err(message.into()),
            }
        }
    }

    fn planned_result() -> OperationResult {
        serde_json::from_value(serde_json::json!({
            "outcome": "planned",
            "changes": [
                {"resource": "openshell_workspace.deployment", "actions": ["create"]}
            ]
        }))
        .unwrap()
    }

    fn applied_result() -> OperationResult {
        OperationResult {
            outcome: Outcome::Succeeded,
            changes: vec![Change {
                resource: "openshell_workspace.deployment".into(),
                actions: vec!["create".into()],
                reason: None,
            }],
            ..serde_json::from_value(serde_json::json!({"outcome": "succeeded", "changes": []}))
                .unwrap()
        }
    }

    fn openclaw_document() -> Document {
        let yaml = include_str!("../../../examples/onboarding/openclaw.yaml").replace(
            "sha256:0000000000000000000000000000000000000000000000000000000000000000",
            "sha256:1111111111111111111111111111111111111111111111111111111111111111",
        );
        Document::parse(yaml.as_bytes()).unwrap()
    }

    fn cli_with_state(state: &Path) -> Cli {
        let mut cli = Cli::try_parse_from([
            "nemoclaw",
            "--progress",
            "off",
            "--state-dir",
            &state.display().to_string(),
            "onboard",
        ])
        .unwrap();
        cli.state_dir = state.to_path_buf();
        cli
    }

    #[tokio::test]
    async fn confirming_after_plan_runs_apply_and_reports_apply_telemetry() {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("deployment.yaml");
        let cli = cli_with_state(&dir.path().join("state"));
        let doc = openclaw_document();
        let mut executor = FakeExecutor::succeeding();
        executor.check_secret_name = Some("NVIDIA_API_KEY".into());
        // Answer "y" to apply confirmation, then supply NVIDIA_API_KEY if not in env.
        let mut input = tokio::io::BufReader::new(&b"y\ntest-key-value\n"[..]).lines();
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();

        let outcome = continue_after_save(
            &cli,
            &output,
            &doc,
            &mut input,
            &mut stdout,
            &mut stderr,
            &CancellationToken::new(),
            &mut executor,
        )
        .await;

        assert_eq!(outcome.exit_code, ExitCode::SUCCESS);
        assert_eq!(executor.plan_calls, 1);
        assert_eq!(executor.apply_calls, 1);
        assert!(executor.seen_apply_secret.is_some());
        let (ended, _) = outcome.apply_telemetry.expect("apply telemetry recorded");
        assert_eq!(ended.0, telemetry::record::Outcome::Succeeded);
        let stdout = String::from_utf8(stdout).unwrap();
        assert!(stdout.contains("is running"), "{stdout}");
    }

    #[tokio::test]
    async fn an_unreported_plan_never_prompts_for_or_runs_apply() {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("deployment.yaml");
        let cli = cli_with_state(&dir.path().join("state"));
        let doc = openclaw_document();
        // An empty slice fails on write; buffering defers that error until flush.
        for capacity in [0, 65536] {
            let mut stdout = std::io::BufWriter::with_capacity(capacity, &mut [][..]);
            let mut stderr = Vec::new();
            let mut input = tokio::io::BufReader::new(&b"yes\ntest-key-value\n"[..]).lines();
            let mut executor = FakeExecutor::succeeding();
            let outcome = continue_after_save(
                &cli,
                &output,
                &doc,
                &mut input,
                &mut stdout,
                &mut stderr,
                &CancellationToken::new(),
                &mut executor,
            )
            .await;
            assert_eq!(executor.plan_calls, 1);
            assert_eq!(executor.apply_calls, 0);
            assert_eq!(outcome.exit_code, ExitCode::FAILURE);
            assert!(outcome.apply_telemetry.is_none());
            assert_eq!(input.next_line().await.unwrap().as_deref(), Some("yes"));
            let message = String::from_utf8(stderr).unwrap();
            assert!(message.contains("could not be reported"), "{message}");
            assert!(!message.contains("Launch "), "{message}");
        }
    }

    #[tokio::test]
    async fn declining_apply_keeps_saved_yaml_and_prints_follow_up_command() {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("my-agent.yaml");
        let state = dir.path().join("custom-state");
        let cli = cli_with_state(&state);
        let doc = openclaw_document();
        let mut executor = FakeExecutor::succeeding();
        // Pressing Enter (empty line) declines by default.
        let mut input = tokio::io::BufReader::new(&b"\n"[..]).lines();
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();

        let outcome = continue_after_save(
            &cli,
            &output,
            &doc,
            &mut input,
            &mut stdout,
            &mut stderr,
            &CancellationToken::new(),
            &mut executor,
        )
        .await;

        assert_eq!(outcome.exit_code, ExitCode::SUCCESS);
        assert_eq!(executor.plan_calls, 1);
        assert_eq!(executor.apply_calls, 0);
        assert!(outcome.apply_telemetry.is_none());
        let stdout = String::from_utf8(stdout).unwrap();
        assert!(stdout.contains("Saved"), "{stdout}");
        assert!(stdout.contains("nemoclaw apply --state-dir"), "{stdout}");
        assert!(stdout.contains("my-agent.yaml"), "{stdout}");
    }

    #[tokio::test]
    async fn plan_failure_preserves_yaml_and_prints_plan_retry_command() {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("deployment.yaml");
        let cli = cli_with_state(&dir.path().join("state"));
        let doc = openclaw_document();
        let mut executor = FakeExecutor::succeeding();
        executor.plan_result = Some(Err("port 18080 is already in use".into()));
        let mut input = tokio::io::BufReader::new(&b""[..]).lines();
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();

        let outcome = continue_after_save(
            &cli,
            &output,
            &doc,
            &mut input,
            &mut stdout,
            &mut stderr,
            &CancellationToken::new(),
            &mut executor,
        )
        .await;

        assert_eq!(outcome.exit_code, ExitCode::FAILURE);
        assert_eq!(executor.plan_calls, 1);
        assert_eq!(executor.apply_calls, 0);
        assert!(outcome.apply_telemetry.is_none());
        let stderr = String::from_utf8(stderr).unwrap();
        assert!(stderr.contains("Couldn't prepare"), "{stderr}");
        assert!(stderr.contains("saved; state:"), "{stderr}");
        assert!(stderr.contains("nemoclaw plan"), "{stderr}");
    }

    /// State another deployment holds fails the plan of newly onboarded
    /// YAML; retrying in the same state would fail the same way.
    #[tokio::test]
    async fn plan_over_another_deployments_state_retries_in_a_separate_state_directory() {
        for verbose in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let output = dir.path().join("deployment.yaml");
            let state = dir.path().join("state");
            std::fs::create_dir_all(&state).unwrap();
            let mut cli = cli_with_state(&state);
            cli.verbose = verbose;
            let doc = openclaw_document();
            let mut executor = FakeExecutor::succeeding();
            executor.plan_error = Some(Error::Conflict(nemoclaw_sdk::STATE_BOUND_ELSEWHERE));
            let mut input = tokio::io::BufReader::new(&b"test-key\n"[..]).lines();
            let mut stdout = Vec::new();
            let mut stderr = Vec::new();

            let outcome = continue_after_save(
                &cli,
                &output,
                &doc,
                &mut input,
                &mut stdout,
                &mut stderr,
                &CancellationToken::new(),
                &mut executor,
            )
            .await;

            assert_eq!(outcome.exit_code, ExitCode::FAILURE);
            let stderr = String::from_utf8(stderr).unwrap();
            assert!(
                stderr.contains(
                    "This state directory holds a deployment with a different UID or gateway kind."
                ),
                "{stderr}"
            );
            assert!(stderr.contains("use the YAML that created it"), "{stderr}");
            assert!(
                stderr.contains(&format!(
                    "nemoclaw plan --state-dir {} {}",
                    formatting::shell_word(&dir.path().join("state-2").display().to_string()),
                    formatting::shell_word(&output.display().to_string())
                )),
                "verbose={verbose}: {stderr}"
            );
            assert!(
                !stderr.contains(&format!(
                    "--state-dir {} ",
                    formatting::shell_word(&state.display().to_string())
                )),
                "verbose={verbose}: {stderr}"
            );
        }
    }

    /// Something else on the dashboard's local port, such as a NemoClaw
    /// Classic gateway, would answer the browser in place of the forward.
    #[tokio::test]
    async fn a_dashboard_port_in_use_starts_no_forward_and_says_how_to_open_it_later() {
        let occupied = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = occupied.local_addr().unwrap().port();
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("deployment.yaml");
        let cli = cli_with_state(&dir.path().join("state"));
        let doc = openclaw_document();
        let mut executor = FakeExecutor::succeeding();
        executor.apply_result = Some(Ok(serde_json::from_value(serde_json::json!({
            "outcome": "succeeded",
            "changes": [],
            "interfaces": [
                {"sandbox": "assistant", "interface": "dashboard", "port": port, "signIn": "none"}
            ]
        }))
        .unwrap()));
        let key = if std::env::var_os("NVIDIA_API_KEY").is_some() {
            ""
        } else {
            "test-key\n"
        };
        // Confirm apply, supply the key, then pick "Start web dashboard".
        let answers = format!("y\n{key}1\n");
        let mut input = tokio::io::BufReader::new(answers.as_bytes()).lines();
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();

        let outcome = continue_after_save(
            &cli,
            &output,
            &doc,
            &mut input,
            &mut stdout,
            &mut stderr,
            &CancellationToken::new(),
            &mut executor,
        )
        .await;

        assert!(outcome.launch_openshell.is_none());
        assert_eq!(outcome.exit_code, ExitCode::SUCCESS);
        let stderr = String::from_utf8(stderr).unwrap();
        assert!(
            stderr.contains(&format!(
                "Port {port} on this machine is already in use, so the dashboard can't be forwarded. Stop the program using it (for example a NemoClaw Classic gateway on 18789), then run:"
            )),
            "{stderr}"
        );
        assert!(
            stderr.contains(&format!(
                " -- forward service assistant --target-port {port} --local 127.0.0.1:{port}"
            )),
            "{stderr}"
        );
        let stdout = String::from_utf8(stdout).unwrap();
        assert!(!stdout.contains("Opening web dashboard"), "{stdout}");
        drop(occupied);
    }

    #[test]
    fn a_local_port_counts_as_in_use_only_while_something_holds_it() {
        let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(local_port_in_use(port));
        drop(listener);
        assert!(!local_port_in_use(port));
    }

    #[tokio::test]
    async fn apply_failure_after_mutation_reports_remaining_state_and_retry_command() {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("deployment.yaml");
        let cli = cli_with_state(&dir.path().join("state"));
        let doc = openclaw_document();
        let mut executor = FakeExecutor::succeeding();
        executor.apply_mutated = true;
        executor.apply_result = Some(Err("sandbox failed to start".into()));
        let mut input = tokio::io::BufReader::new(&b"yes\ntest-key\n"[..]).lines();
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();

        let outcome = continue_after_save(
            &cli,
            &output,
            &doc,
            &mut input,
            &mut stdout,
            &mut stderr,
            &CancellationToken::new(),
            &mut executor,
        )
        .await;

        assert_eq!(outcome.exit_code, ExitCode::FAILURE);
        assert_eq!(executor.apply_calls, 1);
        let (ended, _) = outcome.apply_telemetry.expect("apply failure telemetry");
        assert_eq!(ended.0, telemetry::record::Outcome::Failed);
        assert_eq!(ended.2, telemetry::record::FailureStage::Apply);
        let stderr = String::from_utf8(stderr).unwrap();
        assert!(stderr.contains("Couldn't start"), "{stderr}");
        assert!(
            stderr.contains("Resource state is not confirmed"),
            "{stderr}"
        );
        assert!(stderr.contains("saved; state:"), "{stderr}");
        assert!(stderr.contains("nemoclaw apply"), "{stderr}");
    }

    #[tokio::test]
    async fn cancelling_at_confirmation_skips_apply_and_keeps_yaml() {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("deployment.yaml");
        let cli = cli_with_state(&dir.path().join("state"));
        let doc = openclaw_document();
        let mut executor = FakeExecutor::succeeding();
        let cancel = CancellationToken::new();
        cancel.cancel();
        let mut input = tokio::io::BufReader::new(&b"y\n"[..]).lines();
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();

        let outcome = continue_after_save(
            &cli,
            &output,
            &doc,
            &mut input,
            &mut stdout,
            &mut stderr,
            &cancel,
            &mut executor,
        )
        .await;

        assert_eq!(outcome.exit_code, ExitCode::from(130));
        assert_eq!(executor.apply_calls, 0);
        let stderr = String::from_utf8(stderr).unwrap();
        assert!(stderr.contains("Launch skipped"), "{stderr}");
        assert!(stderr.contains("nemoclaw apply"), "{stderr}");
    }

    #[tokio::test]
    async fn placeholder_image_skips_apply_prompt_and_keeps_yaml() {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("deployment.yaml");
        let cli = cli_with_state(&dir.path().join("state"));
        let doc = Document::parse(
            include_bytes!("../../../examples/onboarding/openclaw.yaml").as_slice(),
        )
        .unwrap();
        let mut executor = FakeExecutor::succeeding();
        let mut input = tokio::io::BufReader::new(&b"y\n"[..]).lines();
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();

        let outcome = continue_after_save(
            &cli,
            &output,
            &doc,
            &mut input,
            &mut stdout,
            &mut stderr,
            &CancellationToken::new(),
            &mut executor,
        )
        .await;

        assert_eq!(outcome.exit_code, ExitCode::SUCCESS);
        assert_eq!(executor.plan_calls, 1);
        assert_eq!(executor.apply_calls, 0);
        let stderr = String::from_utf8(stderr).unwrap();
        assert!(stderr.contains("Cannot launch yet:"), "{stderr}");
        assert!(stderr.contains("nemoclaw apply"), "{stderr}");
    }

    #[test]
    fn confirm_apply_accepts_only_explicit_yes() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        for (input, expected) in [
            ("y\n", true),
            ("Y\n", true),
            ("yes\n", true),
            ("YES\n", true),
            ("  y  \n", true),
            ("\n", false),
            ("n\n", false),
            ("no\n", false),
            ("maybe\n", false),
            ("", false),
        ] {
            let mut lines = tokio::io::BufReader::new(input.as_bytes()).lines();
            let mut prompts = Vec::new();
            let confirmed = rt
                .block_on(confirm_prompt(
                    "Launch hermes now?",
                    &mut lines,
                    &mut prompts,
                    &CancellationToken::new(),
                ))
                .unwrap();
            assert_eq!(confirmed, expected, "input={input:?}");
        }
    }

    #[test]
    fn a_dashboard_whose_port_is_taken_is_offered_as_in_use() {
        let occupied = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = occupied.local_addr().unwrap().port();
        let cli = Cli::try_parse_from(["nemoclaw", "onboard"]).unwrap();
        let context =
            RenderContext::for_onboard(&cli, "Apply", "deployment.yaml".into(), "openclaw".into());
        let result: OperationResult = serde_json::from_value(serde_json::json!({
            "outcome": "succeeded",
            "changes": [],
            "interfaces": [
                {"sandbox": "assistant", "interface": "dashboard", "port": port, "signIn": "none"}
            ]
        }))
        .unwrap();
        let choices = interactive_launch_choices("openclaw", &result, &context);
        let dashboard = &choices[0];
        assert!(
            !dashboard.detail.contains("in your browser"),
            "{}",
            dashboard.detail
        );
        assert!(
            dashboard.detail.contains(&format!("Port {port} is in use")),
            "{}",
            dashboard.detail
        );
        drop(occupied);
        let choices = interactive_launch_choices("openclaw", &result, &context);
        assert!(
            choices[0].detail.contains("in your browser"),
            "{}",
            choices[0].detail
        );
    }

    #[test]
    fn interactive_launch_offers_terminal_ui_dashboard_and_exit() {
        let cli = Cli::try_parse_from(["nemoclaw", "onboard"]).unwrap();
        let context =
            RenderContext::for_onboard(&cli, "Apply", "deployment.yaml".into(), "hermes".into());
        let hermes: OperationResult = serde_json::from_value(serde_json::json!({
            "outcome": "succeeded",
            "changes": [],
            "interfaces": [
                {"sandbox": "assistant", "interface": "dashboard", "port": 9119, "signIn": "none"},
                {
                    "sandbox": "assistant",
                    "interface": "terminal",
                    "port": 9119,
                    "signIn": "terminal_command",
                    "terminal": "/opt/fabric/bin/python -m nemo_fabric_adapters.hermes.terminal"
                }
            ]
        }))
        .unwrap();
        let choices = interactive_launch_choices("hermes", &hermes, &context);
        assert_eq!(choices.len(), 3);
        assert_eq!(choices[0].label, "Open terminal UI");
        assert_eq!(choices[1].label, "Start web dashboard");
        assert_eq!(choices[2].label, "Exit and show commands");
        assert_eq!(choices[2].action, LaunchAction::ExitAndShowCommands);
        let LaunchAction::OpenShell { args, open_url, .. } = &choices[0].action else {
            panic!("expected OpenShell action for terminal UI");
        };
        assert_eq!(open_url, &None);
        assert_eq!(
            args,
            &vec![
                OsString::from("sandbox"),
                "exec".into(),
                "-n".into(),
                "assistant".into(),
                "--tty".into(),
                "--".into(),
                "/opt/fabric/bin/python".into(),
                "-m".into(),
                "nemo_fabric_adapters.hermes.terminal".into(),
            ]
        );
        let LaunchAction::OpenShell { args, open_url, .. } = &choices[1].action else {
            panic!("expected OpenShell action for dashboard");
        };
        assert_eq!(open_url, &Some((9119, "http://127.0.0.1:9119".into())));
        assert_eq!(
            args,
            &vec![
                OsString::from("forward"),
                "service".into(),
                "assistant".into(),
                "--target-port".into(),
                "9119".into(),
                "--local".into(),
                "127.0.0.1:9119".into(),
            ]
        );
    }

    fn launch_choices() -> Vec<LaunchChoice> {
        vec![
            LaunchChoice {
                label: "Exit".into(),
                detail: "show commands".into(),
                action: LaunchAction::ExitAndShowCommands,
            },
            LaunchChoice {
                label: "Shell".into(),
                detail: "open a shell".into(),
                action: LaunchAction::OpenShell {
                    notice: String::new(),
                    args: vec![],
                    open_url: None,
                    forward_later: None,
                },
            },
        ]
    }

    #[tokio::test]
    async fn launch_menu_reprompts_on_invalid_choice() {
        let choices = launch_choices();
        let mut lines = tokio::io::BufReader::new(&b"9\nabc\n0\n2\n"[..]).lines();
        let mut prompts = Vec::new();
        let cancel = CancellationToken::new();
        let picked = read_launch_choice(&choices, &mut lines, &mut prompts, &cancel).await;
        assert_eq!(picked, Some(choices[1].action.clone()));
        let text = String::from_utf8(prompts).unwrap();
        assert_eq!(text.matches("Choose [1-2]").count(), 4);
    }

    #[tokio::test]
    async fn launch_menu_blank_line_exits() {
        let choices = launch_choices();
        let mut lines = tokio::io::BufReader::new(&b"\n"[..]).lines();
        let mut prompts = Vec::new();
        let cancel = CancellationToken::new();
        let picked = read_launch_choice(&choices, &mut lines, &mut prompts, &cancel).await;
        assert_eq!(picked, Some(LaunchAction::ExitAndShowCommands));
    }

    #[tokio::test]
    async fn launch_menu_eof_returns_none() {
        let choices = launch_choices();
        let mut lines = tokio::io::BufReader::new(&b""[..]).lines();
        let mut prompts = Vec::new();
        let cancel = CancellationToken::new();
        let picked = read_launch_choice(&choices, &mut lines, &mut prompts, &cancel).await;
        assert_eq!(picked, None);
    }
}

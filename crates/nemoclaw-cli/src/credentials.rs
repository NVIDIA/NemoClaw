// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use nemoclaw_sdk::{
    CancellationToken, Deployment, Error, ObservationError, Secrets, config::Document,
};
use std::{collections::BTreeMap, fmt, io::Write, sync::Arc};
use tokio::io::{AsyncBufRead, Lines};

#[derive(Debug)]
pub(crate) struct FulfillmentError(String);
impl fmt::Display for FulfillmentError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}
impl std::error::Error for FulfillmentError {}

#[derive(Debug, Default, Clone)]
pub(crate) struct TransientSecrets(BTreeMap<String, String>);
impl TransientSecrets {
    /// Adds the unresolved references that `environment` sets, without
    /// asking for the others.
    fn add_available<'a>(
        &mut self,
        references: impl IntoIterator<Item = &'a str>,
        mut environment: impl FnMut(&str) -> Option<String>,
    ) {
        for reference in references {
            if !self.0.contains_key(reference)
                && let Some(value) = environment(reference).filter(|value| !value.is_empty())
            {
                self.0.insert(reference.to_owned(), value);
            }
        }
    }
}
impl Secrets for TransientSecrets {
    fn resolve(&self, reference: &str) -> Result<String, ObservationError> {
        self.0
            .get(reference)
            .filter(|value| !value.is_empty())
            .cloned()
            .ok_or(ObservationError::Authentication)
    }
}

#[derive(Clone, Copy)]
enum PromptMode {
    Unavailable,
    Visible,
    Hidden,
}

#[cfg(unix)]
enum Terminal {
    Stdin(std::io::Stdin),
    #[cfg(test)]
    File(std::fs::File),
}
#[cfg(unix)]
impl std::os::fd::AsFd for Terminal {
    fn as_fd(&self) -> std::os::fd::BorrowedFd<'_> {
        match self {
            Self::Stdin(terminal) => terminal.as_fd(),
            #[cfg(test)]
            Self::File(terminal) => terminal.as_fd(),
        }
    }
}

#[cfg(unix)]
struct EchoGuard {
    terminal: Terminal,
    original: Option<nix::sys::termios::Termios>,
}
#[cfg(unix)]
impl EchoGuard {
    fn stdin() -> std::io::Result<Self> {
        Self::new(Terminal::Stdin(std::io::stdin()))
    }

    fn new(terminal: Terminal) -> std::io::Result<Self> {
        use nix::sys::termios::{LocalFlags, SetArg, tcgetattr, tcsetattr};
        let original = tcgetattr(&terminal).map_err(std::io::Error::other)?;
        let mut hidden = original.clone();
        hidden.local_flags.remove(LocalFlags::ECHO);
        tcsetattr(&terminal, SetArg::TCSANOW, &hidden).map_err(std::io::Error::other)?;
        Ok(Self {
            terminal,
            original: Some(original),
        })
    }

    fn restore(&mut self) -> std::io::Result<()> {
        use nix::sys::termios::{SetArg, tcsetattr};
        if let Some(original) = self.original.as_ref() {
            tcsetattr(&self.terminal, SetArg::TCSANOW, original).map_err(std::io::Error::other)?;
            self.original = None;
        }
        Ok(())
    }
}
impl Drop for EchoGuard {
    fn drop(&mut self) {
        let _ = self.restore();
    }
}

/// The console mode flag that echoes typed input. Line input stays on, so
/// credentials are still read a line at a time.
#[cfg(windows)]
const ENABLE_ECHO_INPUT: u32 = 0x0004;

#[cfg(windows)]
struct EchoGuard {
    console: crossterm_winapi::ConsoleMode,
    original: Option<u32>,
}
#[cfg(windows)]
impl EchoGuard {
    fn stdin() -> std::io::Result<Self> {
        use crossterm_winapi::{ConsoleMode, Handle, HandleType};
        Self::new(ConsoleMode::from(Handle::new(HandleType::InputHandle)?))
    }

    fn new(console: crossterm_winapi::ConsoleMode) -> std::io::Result<Self> {
        let original = console.mode()?;
        console.set_mode(original & !ENABLE_ECHO_INPUT)?;
        Ok(Self {
            console,
            original: Some(original),
        })
    }

    fn restore(&mut self) -> std::io::Result<()> {
        if let Some(original) = self.original {
            self.console.set_mode(original)?;
            self.original = None;
        }
        Ok(())
    }
}

/// Resolves the `required` references from `secrets`, the environment, or by
/// asking, and adds the document's other references that the environment sets.
/// Reusing `secrets` across `plan` and `apply` avoids prompting twice for the
/// same variable.
#[expect(
    clippy::too_many_arguments,
    reason = "shares transient secrets and prompt writer across plan and apply"
)]
pub(crate) async fn fulfill_into<R: AsyncBufRead + Unpin>(
    secrets: &mut TransientSecrets,
    document: &Document,
    required: Vec<&str>,
    non_interactive: bool,
    can_prompt: bool,
    prompt_prefix: &str,
    lines: &mut Lines<R>,
    prompts: &mut impl Write,
    cancel: &CancellationToken,
) -> Result<Arc<dyn Secrets>, Box<dyn std::error::Error>> {
    use std::io::IsTerminal;
    let prompt_mode = if !can_prompt {
        PromptMode::Unavailable
    } else if std::io::stdin().is_terminal() {
        PromptMode::Hidden
    } else {
        PromptMode::Visible
    };
    fulfill_references_into(
        secrets,
        required,
        non_interactive,
        |name| nemoclaw_sdk::EnvironmentSecrets.resolve(name).ok(),
        prompt_mode,
        prompt_prefix,
        lines,
        prompts,
        cancel,
    )
    .await?;
    secrets.add_available(document.credential_names(), |name| {
        nemoclaw_sdk::EnvironmentSecrets.resolve(name).ok()
    });
    Ok(Arc::new(secrets.clone()))
}

/// Resolves the `required` references from the environment or by asking, and
/// the document's other references that the environment sets. The SDK
/// reports a missing one that the operation doesn't read as deferred.
pub(crate) async fn fulfill<R: AsyncBufRead + Unpin>(
    document: &Document,
    required: Vec<&str>,
    non_interactive: bool,
    can_prompt: bool,
    lines: &mut Lines<R>,
    cancel: &CancellationToken,
) -> Result<Arc<dyn Secrets>, Box<dyn std::error::Error>> {
    let mut secrets = TransientSecrets::default();
    let mut stderr = std::io::stderr().lock();
    fulfill_into(
        &mut secrets,
        document,
        required,
        non_interactive,
        can_prompt,
        "",
        lines,
        &mut stderr,
        cancel,
    )
    .await
}

pub(crate) async fn attach<R: AsyncBufRead + Unpin>(
    deployment: Deployment,
    document: &Document,
    required: Vec<&str>,
    non_interactive: bool,
    can_prompt: bool,
    lines: &mut Lines<R>,
    cancel: &CancellationToken,
) -> Result<Deployment, Box<dyn std::error::Error>> {
    Ok(deployment.with_secrets(
        fulfill(
            document,
            required,
            non_interactive,
            can_prompt,
            lines,
            cancel,
        )
        .await?,
    ))
}

#[cfg(test)]
async fn fulfill_references<'a, R, I, E>(
    references: I,
    non_interactive: bool,
    environment: E,
    prompt_mode: PromptMode,
    lines: &mut Lines<R>,
    prompts: &mut impl Write,
    cancel: &CancellationToken,
) -> Result<TransientSecrets, Box<dyn std::error::Error>>
where
    R: AsyncBufRead + Unpin,
    I: IntoIterator<Item = &'a str>,
    E: FnMut(&str) -> Option<String>,
{
    let mut secrets = TransientSecrets::default();
    fulfill_references_into(
        &mut secrets,
        references,
        non_interactive,
        environment,
        prompt_mode,
        "",
        lines,
        prompts,
        cancel,
    )
    .await?;
    Ok(secrets)
}

#[expect(
    clippy::too_many_arguments,
    reason = "internal helper taking injectable environment and prompt I/O for unit tests"
)]
async fn fulfill_references_into<'a, R, I, E>(
    secrets: &mut TransientSecrets,
    references: I,
    non_interactive: bool,
    mut environment: E,
    prompt_mode: PromptMode,
    prompt_prefix: &str,
    lines: &mut Lines<R>,
    prompts: &mut impl Write,
    cancel: &CancellationToken,
) -> Result<(), Box<dyn std::error::Error>>
where
    R: AsyncBufRead + Unpin,
    I: IntoIterator<Item = &'a str>,
    E: FnMut(&str) -> Option<String>,
{
    let references: std::collections::BTreeSet<_> = references.into_iter().collect();
    let mut missing = Vec::new();
    for reference in references {
        if secrets.0.contains_key(reference) {
            continue;
        }
        if let Some(value) = environment(reference).filter(|value| !value.is_empty()) {
            secrets.0.insert(reference.to_owned(), value);
        } else {
            missing.push(reference);
        }
    }
    if non_interactive && !missing.is_empty() {
        return Err(FulfillmentError(format!(
            "missing credential environment variables: {}",
            missing.join(", ")
        ))
        .into());
    }
    if matches!(prompt_mode, PromptMode::Unavailable) && !missing.is_empty() {
        let names = missing.join(", ");
        return Err(FulfillmentError(format!(
            "cannot prompt for credentials while reading configuration from standard input; set {names} in the environment before running, or pass the YAML as a file path instead of - so the command can prompt for {}",
            if missing.len() == 1 { "it" } else { "them" }
        ))
        .into());
    }
    for reference in missing {
        if let Some(url) = nemoclaw_authoring::ProviderPreset::for_credential_reference(reference)
            .and_then(nemoclaw_authoring::ProviderPreset::key_url)
        {
            writeln!(prompts, "{prompt_prefix}Get a key at {url}")?;
        }
        let mut attempts = 0;
        let value = loop {
            attempts += 1;
            let echo = matches!(prompt_mode, PromptMode::Hidden)
                .then(EchoGuard::stdin)
                .transpose()?;
            let value =
                read_credential(prompt_prefix, reference, lines, prompts, cancel, echo).await?;
            if !value.is_empty() {
                break value;
            }
            if attempts == CREDENTIAL_ATTEMPTS {
                return Err(
                    FulfillmentError(format!("credential {reference} must not be empty")).into(),
                );
            }
            // A hidden prompt already ended its line; a visible one read
            // input that a terminal didn't echo.
            if matches!(prompt_mode, PromptMode::Visible) {
                writeln!(prompts)?;
            }
            writeln!(
                prompts,
                "{prompt_prefix}{reference} can't be empty; enter its value, or press Ctrl+C to stop."
            )?;
        };
        secrets.0.insert(reference.to_owned(), value);
    }
    Ok(())
}

/// How many times an empty credential answer is asked for before failing.
const CREDENTIAL_ATTEMPTS: usize = 3;

async fn read_credential<R: AsyncBufRead + Unpin>(
    prefix: &str,
    reference: &str,
    lines: &mut Lines<R>,
    prompts: &mut impl Write,
    cancel: &CancellationToken,
    mut echo: Option<EchoGuard>,
) -> Result<String, Box<dyn std::error::Error>> {
    let input: Result<Option<String>, Box<dyn std::error::Error>> = if let Err(error) =
        write!(prompts, "{prefix}Credential for {reference}: ").and_then(|()| prompts.flush())
    {
        Err(error.into())
    } else {
        tokio::select! {
        biased;
            () = cancel.cancelled() => Err(Error::Cancelled.into()),
            value = lines.next_line() => Ok(value?),
        }
    };
    if let Some(echo) = echo.as_mut() {
        echo.restore()?;
        writeln!(prompts)?;
    }
    input?.ok_or_else(|| {
        FulfillmentError(format!("credential input ended before {reference}")).into()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncBufReadExt;

    const SENTINEL: &str = "credential-value-sentinel";

    #[tokio::test]
    async fn environment_precedes_prompts_and_duplicate_references_resolve_once() {
        let mut prompts = Vec::new();
        let mut input = tokio::io::BufReader::new(&b"unused\n"[..]).lines();
        let resolver = fulfill_references(
            ["API_KEY", "API_KEY"],
            false,
            |name| (name == "API_KEY").then(|| SENTINEL.into()),
            PromptMode::Visible,
            &mut input,
            &mut prompts,
            &CancellationToken::new(),
        )
        .await
        .unwrap();

        assert!(prompts.is_empty());
        assert_eq!(resolver.resolve("API_KEY").unwrap(), SENTINEL);
        assert!(resolver.resolve("OTHER_KEY").is_err());
    }

    #[tokio::test]
    async fn interactive_fulfillment_prompts_only_for_sorted_unresolved_references() {
        let mut prompts = Vec::new();
        let mut input = tokio::io::BufReader::new(&b"first-secret\nsecond-secret\n"[..]).lines();
        let resolver = fulfill_references(
            ["Z_KEY", "ENV_KEY", "A_KEY"],
            false,
            |name| (name == "ENV_KEY").then(|| "environment-secret".into()),
            PromptMode::Visible,
            &mut input,
            &mut prompts,
            &CancellationToken::new(),
        )
        .await
        .unwrap();

        assert_eq!(
            String::from_utf8(prompts).unwrap(),
            "Credential for A_KEY: Credential for Z_KEY: "
        );
        assert_eq!(resolver.resolve("A_KEY").unwrap(), "first-secret");
        assert_eq!(resolver.resolve("ENV_KEY").unwrap(), "environment-secret");
        assert_eq!(resolver.resolve("Z_KEY").unwrap(), "second-secret");
    }

    #[tokio::test]
    async fn non_interactive_missing_and_cancellation_are_reference_only() {
        let mut prompts = Vec::new();
        let mut input = tokio::io::BufReader::new(&b""[..]).lines();
        let error = fulfill_references(
            ["Z_KEY", "A_KEY"],
            true,
            |_| None,
            PromptMode::Visible,
            &mut input,
            &mut prompts,
            &CancellationToken::new(),
        )
        .await
        .unwrap_err();
        assert_eq!(
            error.to_string(),
            "missing credential environment variables: A_KEY, Z_KEY"
        );
        assert!(!error.to_string().contains(SENTINEL));
        assert!(prompts.is_empty());

        let cancel = CancellationToken::new();
        cancel.cancel();
        let error = fulfill_references(
            ["A_KEY"],
            false,
            |_| None,
            PromptMode::Visible,
            &mut input,
            &mut prompts,
            &cancel,
        )
        .await
        .unwrap_err();
        assert!(matches!(
            error.downcast_ref::<Error>(),
            Some(Error::Cancelled)
        ));
        assert!(!String::from_utf8(prompts).unwrap().contains(SENTINEL));
    }

    #[tokio::test]
    async fn stdin_documents_do_not_attempt_impossible_interactive_prompts() {
        let mut prompts = Vec::new();
        let mut input = tokio::io::BufReader::new(&b"unused\n"[..]).lines();
        let error = fulfill_references(
            ["API_KEY"],
            false,
            |_| None,
            PromptMode::Unavailable,
            &mut input,
            &mut prompts,
            &CancellationToken::new(),
        )
        .await
        .unwrap_err();

        let error = error.to_string();
        assert!(error.contains("standard input"), "{error}");
        assert!(
            error.contains("set API_KEY in the environment before running"),
            "{error}"
        );
        assert!(error.contains("pass the YAML as a file path"), "{error}");
        assert!(!error.contains("--non-interactive"), "{error}");
        assert!(prompts.is_empty());
    }

    #[tokio::test]
    async fn a_hosted_providers_credential_prompt_says_where_to_get_a_key() {
        let mut prompts = Vec::new();
        let mut input = tokio::io::BufReader::new(&b"nvidia-secret\nother-secret\n"[..]).lines();
        fulfill_references(
            ["NVIDIA_API_KEY", "OTHER_KEY"],
            false,
            |_| None,
            PromptMode::Visible,
            &mut input,
            &mut prompts,
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(
            String::from_utf8(prompts).unwrap(),
            "Get a key at https://build.nvidia.com/settings/api-keys\nCredential for NVIDIA_API_KEY: Credential for OTHER_KEY: "
        );
    }

    #[tokio::test]
    async fn an_empty_credential_is_asked_for_again_up_to_three_times() {
        let mut prompts = Vec::new();
        let mut input = tokio::io::BufReader::new(&b"\n\nsecond-try\n"[..]).lines();
        let resolver = fulfill_references(
            ["API_KEY"],
            false,
            |_| None,
            PromptMode::Visible,
            &mut input,
            &mut prompts,
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(resolver.resolve("API_KEY").unwrap(), "second-try");
        let prompts = String::from_utf8(prompts).unwrap();
        assert_eq!(
            prompts.matches("Credential for API_KEY: ").count(),
            3,
            "{prompts}"
        );
        assert!(prompts.contains("API_KEY can't be empty"), "{prompts}");

        let mut prompts = Vec::new();
        let mut input = tokio::io::BufReader::new(&b"\n\n\nnever-read\n"[..]).lines();
        let error = fulfill_references(
            ["API_KEY"],
            false,
            |_| None,
            PromptMode::Visible,
            &mut input,
            &mut prompts,
            &CancellationToken::new(),
        )
        .await
        .unwrap_err();
        assert_eq!(error.to_string(), "credential API_KEY must not be empty");
        let prompts = String::from_utf8(prompts).unwrap();
        assert_eq!(
            prompts.matches("Credential for API_KEY: ").count(),
            3,
            "{prompts}"
        );
        assert_eq!(
            input.next_line().await.unwrap().as_deref(),
            Some("never-read")
        );
    }

    #[tokio::test]
    async fn reusing_transient_secrets_avoids_duplicate_prompts_across_plan_and_apply() {
        let mut secrets = TransientSecrets::default();
        let mut prompts = Vec::new();
        let mut input =
            tokio::io::BufReader::new(&b"gateway-secret\ninference-secret\n"[..]).lines();
        fulfill_references_into(
            &mut secrets,
            ["GATEWAY_KEY"],
            false,
            |_| None,
            PromptMode::Visible,
            "",
            &mut input,
            &mut prompts,
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        fulfill_references_into(
            &mut secrets,
            ["GATEWAY_KEY", "INFERENCE_KEY"],
            false,
            |_| None,
            PromptMode::Visible,
            "",
            &mut input,
            &mut prompts,
            &CancellationToken::new(),
        )
        .await
        .unwrap();

        assert_eq!(
            String::from_utf8(prompts).unwrap(),
            "Credential for GATEWAY_KEY: Credential for INFERENCE_KEY: "
        );
        assert_eq!(secrets.resolve("GATEWAY_KEY").unwrap(), "gateway-secret");
        assert_eq!(
            secrets.resolve("INFERENCE_KEY").unwrap(),
            "inference-secret"
        );
    }

    #[tokio::test]
    async fn references_the_command_does_not_read_come_only_from_the_environment() {
        let mut prompts = Vec::new();
        let mut input = tokio::io::BufReader::new(&b"gateway-secret\n"[..]).lines();
        let mut resolver = fulfill_references(
            ["GATEWAY_KEY"],
            false,
            |_| None,
            PromptMode::Visible,
            &mut input,
            &mut prompts,
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        resolver.add_available(["GATEWAY_KEY", "INFERENCE_KEY", "SEARCH_KEY"], |name| {
            (name != "SEARCH_KEY").then(|| format!("environment-{name}"))
        });

        assert_eq!(
            String::from_utf8(prompts).unwrap(),
            "Credential for GATEWAY_KEY: "
        );
        assert_eq!(resolver.resolve("GATEWAY_KEY").unwrap(), "gateway-secret");
        assert_eq!(
            resolver.resolve("INFERENCE_KEY").unwrap(),
            "environment-INFERENCE_KEY"
        );
        assert!(resolver.resolve("SEARCH_KEY").is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminal_echo_is_restored_when_credential_input_is_cancelled() {
        use nix::{pty::openpty, sys::termios};
        use std::fs::File;

        let pair = openpty(None, None).unwrap();
        // Keep the master open so the slave remains a usable terminal during cancellation.
        let _master = pair.master;
        let terminal = File::from(pair.slave);
        let observer = terminal.try_clone().unwrap();
        let original = termios::tcgetattr(&observer).unwrap();
        let echo = EchoGuard::new(Terminal::File(terminal)).unwrap();
        assert!(
            !termios::tcgetattr(&observer)
                .unwrap()
                .local_flags
                .contains(termios::LocalFlags::ECHO)
        );

        let cancel = CancellationToken::new();
        cancel.cancel();
        let mut prompts = Vec::new();
        let mut input = tokio::io::BufReader::new(&b""[..]).lines();
        let error = read_credential("", "API_KEY", &mut input, &mut prompts, &cancel, Some(echo))
            .await
            .unwrap_err();

        assert!(matches!(
            error.downcast_ref::<Error>(),
            Some(Error::Cancelled)
        ));
        assert_eq!(termios::tcgetattr(&observer).unwrap(), original);
    }

    /// The check runs in a child process with a console of its own, so it
    /// needs no console from the test runner.
    #[cfg(windows)]
    #[tokio::test]
    async fn console_echo_is_hidden_and_restored_when_credential_input_is_cancelled() {
        use crossterm_winapi::{ConsoleMode, Handle};
        const CHILD: &str = "NEMOCLAW_TEST_CONSOLE_CHILD";
        const NAME: &str = "credentials::tests::console_echo_is_hidden_and_restored_when_credential_input_is_cancelled";
        if std::env::var_os(CHILD).is_none() {
            use std::os::windows::process::CommandExt;
            const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", NAME, "--nocapture"])
                .env(CHILD, "1")
                .creation_flags(CREATE_NEW_CONSOLE)
                .output()
                .unwrap();
            let report = format!(
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            assert!(
                output.status.success() && report.contains("1 passed"),
                "{report}"
            );
            return;
        }

        let observer = ConsoleMode::from(Handle::current_in_handle().unwrap());
        let original = observer.mode().unwrap();
        assert_ne!(
            original & ENABLE_ECHO_INPUT,
            0,
            "a new console echoes input"
        );
        let echo = EchoGuard::new(ConsoleMode::from(Handle::current_in_handle().unwrap())).unwrap();
        assert_eq!(observer.mode().unwrap(), original & !ENABLE_ECHO_INPUT);

        let cancel = CancellationToken::new();
        cancel.cancel();
        let mut prompts = Vec::new();
        let mut input = tokio::io::BufReader::new(&b""[..]).lines();
        let error = read_credential("", "API_KEY", &mut input, &mut prompts, &cancel, Some(echo))
            .await
            .unwrap_err();

        assert!(matches!(
            error.downcast_ref::<Error>(),
            Some(Error::Cancelled)
        ));
        assert_eq!(observer.mode().unwrap(), original);
    }
}

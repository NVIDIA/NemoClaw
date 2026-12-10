// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::{
    args::{Cli, Command},
    credentials,
    deployment::create as deployment,
    io::document,
};
use nemoclaw_sdk::{
    CancellationToken, OperationResult, Progress,
    config::{Document, Gateway, ManagedGateway, ManagedTarget},
};
use std::{path::Path, sync::Arc};
use tokio::io::{AsyncBufReadExt, AsyncRead};

pub(crate) enum CommandResult {
    Export(Box<Document>),
    /// The directory `compile` wrote, and the files it wrote there.
    Compiled {
        output: std::path::PathBuf,
        files: Vec<String>,
    },
    Authored {
        path: Option<std::path::PathBuf>,
        missing_credentials: Vec<(String, &'static str)>,
    },
    Operation(Box<OperationResult>),
}

fn saved_document(
    path: std::path::PathBuf,
    document: &Document,
    mut available: impl FnMut(&str) -> bool,
) -> CommandResult {
    let plan = document.plan_credential_names();
    let missing_credentials = document
        .credential_names()
        .into_iter()
        .filter(|name| !available(name))
        .map(|name| {
            (
                name.to_owned(),
                if plan.contains(&name) {
                    "plan"
                } else {
                    "apply"
                },
            )
        })
        .collect();
    CommandResult::Authored {
        path: Some(path),
        missing_credentials,
    }
}

/// Runs the command, and puts in `read` the document it read: the input of
/// `apply`, the saved intent of `destroy`, or the file `onboard` wrote.
pub(crate) async fn run<R: AsyncRead + Unpin>(
    cli: Cli,
    mut stdin: R,
    cancel: &CancellationToken,
    force_stop: &CancellationToken,
    progress: Arc<dyn Fn(Progress) + Send + Sync>,
    read: &mut Option<Document>,
) -> Result<CommandResult, Box<dyn std::error::Error>> {
    let Cli {
        state_dir,
        bundle_dir,
        command,
        ..
    } = cli;
    if let Command::Onboard { file, output } = &command {
        let source = file.as_deref().map_or(
            nemoclaw_onboarding::Source::Defaults,
            nemoclaw_onboarding::Source::Template,
        );
        let saved = nemoclaw_onboarding::author(
            source,
            output,
            true,
            cancel,
            option_env!("NEMOCLAW_BUNDLE_VERSION"),
        )
        .await?;
        return if saved {
            let document = document(output, tokio::io::empty(), cancel).await?;
            *read = Some(document.clone());
            Ok(saved_document(output.clone(), &document, |name| {
                std::env::var(name).is_ok_and(|value| !value.is_empty())
            }))
        } else {
            Ok(CommandResult::Authored {
                path: None,
                missing_credentials: Vec::new(),
            })
        };
    }
    if let Command::Compile {
        file,
        output,
        docker_desktop,
    } = &command
    {
        let mut document = document(file, &mut stdin, cancel).await?;
        select_docker_desktop(&mut document, *docker_desktop)?;
        let bundle = crate::deployment::bundle_directory(bundle_dir.as_deref())?;
        let source = if file == Path::new("-") {
            "standard input".to_owned()
        } else {
            file.display().to_string()
        };
        let project =
            nemoclaw_sdk::project::write(&bundle, &document, &source, output, cancel).await?;
        *read = Some(document);
        return Ok(CommandResult::Compiled {
            output: output.clone(),
            files: project.files.into_keys().collect(),
        });
    }
    let mut deployment = deployment(&state_dir, bundle_dir.as_deref(), force_stop, progress)?;
    let result = match command {
        Command::Plan { destroy: true, .. } => deployment.plan_destroy(cancel).await?,
        Command::Plan {
            file: Some(file),
            non_interactive,
            ..
        } => {
            let document = document(&file, &mut stdin, cancel).await?;
            let mut lines = tokio::io::BufReader::new(stdin).lines();
            deployment = credentials::attach(
                deployment,
                &document,
                document.plan_credential_names(),
                non_interactive,
                file != Path::new("-"),
                &mut lines,
                cancel,
            )
            .await?;
            deployment.plan(&document, cancel).await?
        }
        Command::Apply {
            file,
            non_interactive,
            ..
        } => {
            let document = document(&file, &mut stdin, cancel).await?;
            *read = Some(document.clone());
            let mut lines = tokio::io::BufReader::new(stdin).lines();
            deployment = credentials::attach(
                deployment,
                &document,
                document.credential_names(),
                non_interactive,
                file != Path::new("-"),
                &mut lines,
                cancel,
            )
            .await?;
            deployment.apply(&document, cancel).await?
        }
        Command::Plan {
            file: None,
            destroy: false,
            ..
        } => return Err("configuration input is required".into()),
        Command::Export { .. } => {
            return Ok(CommandResult::Export(Box::new(
                deployment.export(cancel).await?,
            )));
        }
        Command::Destroy { .. } => {
            *read = saved_intent(&state_dir);
            deployment.destroy(cancel).await?
        }
        Command::Onboard { .. } => unreachable!("onboarding returns before deployment setup"),
        Command::Compile { .. } => unreachable!("compile returns before deployment setup"),
        Command::OpenShell { .. } => unreachable!("OpenShell runs before deployment dispatch"),
    };
    Ok(CommandResult::Operation(Box::new(result)))
}

fn select_docker_desktop(document: &mut Document, enabled: bool) -> Result<(), &'static str> {
    if enabled {
        let Gateway::Managed(ManagedGateway {
            target: ManagedTarget::Docker(local),
            ..
        }) = &mut document.spec.gateway
        else {
            return Err("--docker-desktop requires a managed Docker gateway");
        };
        local.docker_desktop = true;
    }
    Ok(())
}

/// The document in `<state-dir>/intent.json`, the deployment `destroy` removes,
/// with the sections its agents' definition files held when apply read them.
fn saved_intent(state_dir: &Path) -> Option<Document> {
    let bytes = std::fs::read(state_dir.join("intent.json")).ok()?;
    let mut intent: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let mut document: Document = serde_json::from_value(intent.get_mut("document")?.take()).ok()?;
    if let Some(definitions) = intent.get_mut("definitions") {
        document.hold_agent_definitions(&serde_json::from_value(definitions.take()).ok()?);
    }
    Some(document)
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    use std::{
        pin::Pin,
        task::{Context, Poll},
    };
    use tokio::io::ReadBuf;

    #[test]
    fn compile_selects_docker_desktop_only_when_requested() {
        for enabled in [false, true] {
            let mut document = Document::parse(
                include_bytes!("../../../examples/onboarding/openclaw.yaml").as_slice(),
            )
            .unwrap();
            select_docker_desktop(&mut document, enabled).unwrap();
            let Gateway::Managed(gateway) = &document.spec.gateway else {
                panic!("managed Docker fixture");
            };
            assert_eq!(gateway.target.local().unwrap().docker_desktop, enabled);
        }
    }

    #[test]
    fn saving_reminds_about_missing_credentials_at_the_stage_that_needs_them() {
        let document = Document::parse(
            include_bytes!("../../../examples/onboarding/openclaw.yaml").as_slice(),
        )
        .unwrap();
        let cli = Cli::try_parse_from(["nemoclaw", "onboard"]).unwrap();
        let result = saved_document("deployment.yaml".into(), &document, |_| false);
        let text = crate::formatting::render(
            result,
            crate::args::OutputFormat::Text,
            &crate::formatting::RenderContext::new(&cli),
        )
        .unwrap();
        assert!(
            text.contains("NVIDIA_API_KEY: not set; apply will ask"),
            "{text}"
        );
        assert!(text.contains("not saved in the deployment file"), "{text}");
    }

    struct ForbiddenInput;
    impl AsyncRead for ForbiddenInput {
        fn poll_read(
            self: Pin<&mut Self>,
            _: &mut Context<'_>,
            _: &mut ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            panic!("this command must not read stdin");
        }
    }

    #[tokio::test]
    async fn observation_and_teardown_commands_never_read_input() {
        for args in [
            vec!["nemoclaw", "plan", "--destroy"],
            vec!["nemoclaw", "destroy"],
            vec!["nemoclaw", "export"],
        ] {
            let directory = tempfile::tempdir().unwrap();
            let mut cli = Cli::try_parse_from(args).unwrap();
            cli.bundle_dir = Some(directory.path().join("missing-bundle"));
            cli.state_dir = directory.path().join("state");
            // The real SDK rejects the missing bundle; no runtime is invoked.
            assert!(
                run(
                    cli,
                    ForbiddenInput,
                    &CancellationToken::new(),
                    &CancellationToken::new(),
                    Arc::new(|_| {}),
                    &mut None,
                )
                .await
                .is_err()
            );
        }
    }

    #[tokio::test]
    async fn configuration_commands_validate_injected_input_before_creating_state() {
        for command in ["plan", "apply"] {
            let directory = tempfile::tempdir().unwrap();
            let state = directory.path().join("state");
            let mut cli = Cli::try_parse_from(["nemoclaw", command, "-"]).unwrap();
            cli.state_dir = state.clone();
            cli.bundle_dir = Some(directory.path().join("missing-bundle"));
            let error = run(
                cli,
                &b"apiKey: secret-sentinel"[..],
                &CancellationToken::new(),
                &CancellationToken::new(),
                Arc::new(|_| {}),
                &mut None,
            )
            .await
            .err()
            .unwrap();
            assert!(!error.to_string().contains("secret-sentinel"));
            assert!(!state.exists());
        }
    }

    #[test]
    fn destroy_reads_the_document_saved_in_the_intent() {
        let directory = tempfile::tempdir().unwrap();
        assert_eq!(saved_intent(directory.path()), None);
        let document =
            Document::parse(include_bytes!("../../../examples/agents/openclaw.yaml").as_slice())
                .unwrap();
        let intent = serde_json::json!({"version": 1, "document": document});
        std::fs::write(directory.path().join("intent.json"), intent.to_string()).unwrap();
        assert_eq!(saved_intent(directory.path()), Some(document));
        std::fs::write(directory.path().join("intent.json"), "{broken").unwrap();
        assert_eq!(saved_intent(directory.path()), None);
    }

    #[test]
    fn destroy_reads_definition_file_sections_from_the_intent_not_the_file() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(
            directory.path().join("agent.yaml"),
            "apiVersion: nemoclaw.nvidia.com/v1alpha2
kind: NemoClawAgent
spec:
  mcp:
    servers:
      docs:
        transport: streamable-http
        url: https://docs.example.com/mcp
        exposure: harness_native
",
        )
        .unwrap();
        let text = include_str!("../../../examples/agents/openclaw.yaml")
            .replace("v1alpha1", "v1alpha2")
            .replace(
                "        name: main\n",
                "        name: main\n        definitionFile:\n          path: agent.yaml\n",
            );
        let document = Document::parse_in(text.as_bytes(), directory.path()).unwrap();
        let definitions: std::collections::BTreeMap<_, _> = document
            .spec
            .sandboxes
            .iter()
            .filter_map(|(name, sandbox)| Some((name.clone(), sandbox.agent.definition.clone()?)))
            .collect();
        assert_eq!(definitions.len(), 1);
        let intent =
            serde_json::json!({"version": 1, "document": document, "definitions": definitions});
        std::fs::remove_file(directory.path().join("agent.yaml")).unwrap();
        std::fs::write(directory.path().join("intent.json"), intent.to_string()).unwrap();
        let saved = saved_intent(directory.path()).unwrap();
        assert_eq!(saved, document);
        assert!(crate::telemetry::project::config(Some(&saved)).mcp_configured);
    }
}

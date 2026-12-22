// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::{
    args::{Cli, Command, ExportFormat, OutputFormat},
    dispatch::CommandResult,
    style::{Palette, Tone},
};
use nemoclaw_sdk::{Error, OperationResult, Outcome, documentation_url};
use std::{
    borrow::Cow,
    collections::BTreeSet,
    io::IsTerminal,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

/// Output detail level shared across plan, apply, and error rendering.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Detail {
    /// Rail-aligned, high-level output used by `nemoclaw onboard`.
    Concise,
    /// Standard operator output used by `plan`, `apply`, and `destroy`.
    Standard,
    /// Full diagnostic output (`--verbose`).
    Verbose,
}

/// Presentation context and mutation facts reported by the SDK.
pub(crate) struct RenderContext {
    operation: &'static str,
    detail: Detail,
    deployment_name: Option<String>,
    mutation_started: Arc<AtomicBool>,
    warnings: Arc<Mutex<BTreeSet<String>>>,
    state_dir: PathBuf,
    bundle_dir: Option<PathBuf>,
    input: Option<PathBuf>,
    verbose: bool,
    started: Instant,
    output_palette: Palette,
    error_palette: Palette,
}

impl RenderContext {
    pub(crate) fn new(cli: &Cli) -> Self {
        let (operation, input) = match &cli.command {
            Command::Plan { destroy: true, .. } => ("Destroy plan", None),
            Command::Plan { file, .. } => ("Plan", file.clone()),
            Command::Apply { file, .. } => ("Apply", Some(file.clone())),
            Command::Destroy { .. } => ("Destroy", None),
            Command::Export {
                file: Some(file), ..
            } => ("Export", Some(file.clone())),
            Command::Export {
                format: ExportFormat::Hcl,
                ..
            } => ("Handover", None),
            Command::Export { .. } => ("Export", None),
            Command::Onboard { file, .. } => ("Onboard", file.clone()),
            Command::Diagnostics { .. } => ("Diagnostics", None),
            Command::OpenShell { .. } => ("OpenShell", None),
        };
        Self::for_operation(cli, operation, input)
    }

    pub(crate) fn for_operation(
        cli: &Cli,
        operation: &'static str,
        input: Option<PathBuf>,
    ) -> Self {
        let detail = if cli.verbose {
            Detail::Verbose
        } else {
            Detail::Standard
        };
        Self::with_detail(cli, operation, input, detail, None)
    }

    pub(crate) fn for_onboard(
        cli: &Cli,
        operation: &'static str,
        input: PathBuf,
        deployment_name: String,
    ) -> Self {
        let detail = if cli.verbose {
            Detail::Verbose
        } else {
            Detail::Concise
        };
        Self::with_detail(cli, operation, Some(input), detail, Some(deployment_name))
    }

    pub(crate) fn is_concise(&self) -> bool {
        self.detail == Detail::Concise
    }

    fn with_detail(
        cli: &Cli,
        operation: &'static str,
        input: Option<PathBuf>,
        detail: Detail,
        deployment_name: Option<String>,
    ) -> Self {
        Self {
            operation,
            detail,
            deployment_name,
            mutation_started: Arc::new(AtomicBool::new(false)),
            warnings: Arc::new(Mutex::new(BTreeSet::new())),
            input,
            state_dir: cli.state_dir.clone(),
            bundle_dir: cli.bundle_dir.clone(),
            verbose: cli.verbose,
            started: Instant::now(),
            output_palette: Palette::detect(
                std::io::stdout().is_terminal()
                    && !matches!(cli.progress, crate::args::ProgressMode::Plain),
            ),
            error_palette: Palette::detect(
                std::io::stderr().is_terminal()
                    && !matches!(cli.progress, crate::args::ProgressMode::Plain),
            ),
        }
    }

    pub(crate) fn progress(
        &self,
        display: Arc<dyn Fn(nemoclaw_sdk::Progress) + Send + Sync>,
    ) -> Arc<dyn Fn(nemoclaw_sdk::Progress) + Send + Sync> {
        let mutation_started = self.mutation_started.clone();
        let warnings = self.warnings.clone();
        Arc::new(move |event| {
            // Record synchronously even when progress rendering is disabled or
            // its display channel is closed. Later stages never reset this fact.
            if event == nemoclaw_sdk::Progress::MutationStarted {
                mutation_started.store(true, Ordering::Relaxed);
            }
            if let nemoclaw_sdk::Progress::Warning { message } = &event {
                warnings
                    .lock()
                    .expect("warning collection")
                    .insert(message.clone());
            }
            display(event);
        })
    }

    fn warnings(&self) -> Vec<String> {
        self.warnings
            .lock()
            .expect("warning collection")
            .iter()
            .cloned()
            .collect()
    }

    fn add_warnings(&self, value: &mut serde_json::Value) {
        let warnings = self.warnings();
        if !warnings.is_empty() {
            value["warnings"] = serde_json::json!(warnings);
        }
    }

    fn append_warnings(&self, output: &mut String) {
        let warnings = self.warnings();
        if !warnings.is_empty() {
            output.push_str("\nWarnings:\n");
            for warning in warnings {
                output.push_str(&format!("  {}\n", terminal_text(&warning)));
            }
        }
    }

    pub(crate) fn header(&self) -> String {
        let input = self
            .input
            .as_ref()
            .map(|path| format!(" · {}", terminal_text(&path.display().to_string())))
            .unwrap_or_default();
        format!(
            "{}{input}\nState: {}",
            self.operation,
            terminal_text(&self.state_dir.display().to_string())
        )
    }

    /// `nemoclaw OPERATION` with this deployment's state and bundle, on a
    /// file or, for `None`, on standard input, which the commands name `-`.
    pub(crate) fn follow_up_command(
        &self,
        operation: &str,
        input: Option<&std::path::Path>,
    ) -> String {
        let mut command = self.nemoclaw(operation);
        command.push(' ');
        match input {
            Some(path) => command.push_str(&shell_word(&path.display().to_string())),
            None => command.push('-'),
        }
        terminal_text(&command)
    }

    /// The command to retry `operation` after `error`: in this run's state,
    /// or, when that state holds another deployment, in a separate one.
    pub(crate) fn retry_command(
        &self,
        error: &(dyn std::error::Error + 'static),
        operation: &str,
        input: Option<&std::path::Path>,
    ) -> String {
        if !binds_another_deployment(error) || self.holds_deployment_of(input) {
            return self.follow_up_command(operation, input);
        }
        let uid = input.and_then(document_uid);
        let mut command = self.nemoclaw_in(
            operation,
            &separate_state_dir(&self.state_dir, uid.as_deref()),
        );
        command.push(' ');
        match input {
            Some(path) => command.push_str(&shell_word(&path.display().to_string())),
            None => command.push('-'),
        }
        terminal_text(&command)
    }

    /// Whether this run's state holds the deployment that `input` describes:
    /// the same `metadata.uid`, so the conflict is its gateway kind.
    fn holds_deployment_of(&self, input: Option<&std::path::Path>) -> bool {
        let Some(uid) = input.and_then(document_uid) else {
            return false;
        };
        state_uid(&self.state_dir).as_deref() == Some(uid.as_str())
    }

    /// When this run's state already holds a deployment, which a newly
    /// onboarded one can't share, what that means and how to keep them apart,
    /// for onboarding's welcome screen:
    /// `onboard` names the `--state-dir`, `--output`, and `template` to rerun with.
    pub(crate) fn existing_deployment_notice(
        &self,
        template: Option<&std::path::Path>,
        output: &std::path::Path,
    ) -> Option<String> {
        let bytes = std::fs::read(self.state_dir.join("intent.json")).ok()?;
        let name = serde_json::from_slice::<serde_json::Value>(&bytes)
            .ok()
            .and_then(|intent| {
                intent["document"]["metadata"]["name"]
                    .as_str()
                    .map(|name| format!("deployment {}", terminal_text(name)))
            })
            .unwrap_or_else(|| "another deployment".into());
        let separate = separate_state_dir(&self.state_dir, None);
        let mut onboard = self.nemoclaw_in("onboard", &separate);
        if let Some(template) = template {
            onboard.push(' ');
            onboard.push_str(&shell_word(&template.display().to_string()));
        }
        if output != std::path::Path::new("deployment.yaml") {
            onboard.push_str(&format!(
                " --output {}",
                shell_word(&output.display().to_string())
            ));
        }
        let plan = format!(
            "{} {}",
            self.nemoclaw_in("plan", &separate),
            shell_word(&output.display().to_string())
        );
        Some(format!(
            "The state in {} belongs to {name}, so the deployment you create here needs its own state.\nTo keep them apart from the start, press Esc and run: {}\nOr continue, then plan the saved YAML with its own state: {}",
            terminal_text(&self.state_dir.display().to_string()),
            terminal_text(&onboard),
            terminal_text(&plan),
        ))
    }

    /// `nemoclaw OPERATION` with this run's state and bundle selection.
    fn nemoclaw(&self, operation: &str) -> String {
        self.nemoclaw_in(operation, &self.state_dir)
    }

    /// `nemoclaw OPERATION` with `state_dir` and this run's bundle selection.
    fn nemoclaw_in(&self, operation: &str, state_dir: &std::path::Path) -> String {
        let mut command = format!("nemoclaw {operation}");
        if state_dir != std::path::Path::new(".nemoclaw") {
            command.push_str(&format!(
                " --state-dir {}",
                shell_word(&state_dir.display().to_string())
            ));
        }
        if let Some(bundle) = &self.bundle_dir {
            command.push_str(&format!(
                " --bundle {}",
                shell_word(&bundle.display().to_string())
            ));
        }
        command
    }
}

pub(crate) fn render(
    result: CommandResult,
    format: OutputFormat,
    context: &RenderContext,
) -> Result<String, Box<dyn std::error::Error>> {
    match result {
        CommandResult::Export(document) => Ok(document.yaml()?),
        CommandResult::Compiled { output, files } => Ok(compiled(&output, &files)),
        CommandResult::HandedOver { output, files } => Ok(handed_over(&output, &files, context)),
        CommandResult::Authored { path } => Ok(path
            .map(|path| authored(&path, context))
            .unwrap_or_default()),
        CommandResult::Operation(result) => match format {
            OutputFormat::Text => {
                if context.detail == Detail::Concise
                    && let Some(path) = context.input.as_deref()
                {
                    return Ok(match result.outcome {
                        Outcome::Planned => render_onboard_plan(&result, path, context),
                        Outcome::Succeeded => render_onboard_apply(
                            context.deployment_name.as_deref().unwrap_or("your agent"),
                            &result,
                            path,
                            context,
                        ),
                        Outcome::Destroyed => {
                            let mut output = operation(&result, context);
                            context.append_warnings(&mut output);
                            output
                        }
                    });
                }
                let mut output = operation(&result, context);
                context.append_warnings(&mut output);
                Ok(output)
            }
            OutputFormat::Json => {
                let mut value = serde_json::to_value(&result)?;
                context.add_warnings(&mut value);
                if result.outcome == Outcome::Planned {
                    value["complete"] = serde_json::Value::Bool(result.deferred.is_empty());
                }
                Ok(format!("{}\n", serde_json::to_string_pretty(&value)?))
            }
        },
    }
}

/// What an HCL export of a file wrote, and where to start.
fn compiled(output: &std::path::Path, files: &[String]) -> String {
    let directory = terminal_text(&output.display().to_string());
    format!(
        "Wrote an OpenTofu project to {directory}: {}.\nThe CLI won't read it again. {directory}/README.md says how to install the providers, which credentials to set, and how to tear it down.\n",
        files.join(", ")
    )
}

/// What an HCL export of the deployment wrote and copied, and what to do with
/// the state directory.
fn handed_over(output: &std::path::Path, files: &[String], context: &RenderContext) -> String {
    let directory = terminal_text(&output.display().to_string());
    let state = terminal_text(&context.state_dir.display().to_string());
    format!(
        "Exported the deployment as an OpenTofu project in {directory}: wrote {}, and copied its OpenTofu state.\nDon't run apply or destroy against {state} any more; delete it once OpenTofu plans no changes in {directory}. {directory}/README.md covers providers, credentials, and teardown.\n",
        files.join(", ")
    )
}

/// The save confirmation, with commands that run as printed.
fn authored(path: &std::path::Path, context: &RenderContext) -> String {
    let palette = context.output_palette;
    let plan = palette.paint(&context.follow_up_command("plan", Some(path)), Tone::Accent);
    let apply = palette.paint(
        &context.follow_up_command("apply", Some(path)),
        Tone::Accent,
    );
    let note = palette.paint("Apply pulls images and starts containers.", Tone::Muted);
    format!(
        "  Preview the changes with plan, then apply them:\n\n    {plan}\n    {apply}\n\n  {note}\n"
    )
}

/// One shell word that reads back as `value`; a leading `-` gets `./` so it is not a flag.
pub(crate) fn shell_word(value: &str) -> String {
    let value = if value.starts_with('-') {
        format!("./{value}")
    } else {
        value.to_string()
    };
    shell_argument(&value)
}

fn shell_argument(value: &str) -> String {
    let plain = !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_@%+=:,./-".contains(c));
    if plain {
        value.to_owned()
    } else {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
}

/// External labels are text, never instructions to a terminal emulator.
pub(crate) fn terminal_text(value: &str) -> String {
    value
        .chars()
        .flat_map(|character| {
            if character.is_control()
                || matches!(character, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
            {
                character.escape_default().collect::<Vec<_>>()
            } else {
                vec![character]
            }
        })
        .collect()
}

pub(crate) fn duration(elapsed: Duration) -> String {
    let seconds = elapsed.as_secs();
    if seconds >= 3600 {
        format!(
            "{}h {}m {}s",
            seconds / 3600,
            seconds / 60 % 60,
            seconds % 60
        )
    } else if seconds >= 60 {
        format!("{}m {}s", seconds / 60, seconds % 60)
    } else if seconds == 0 {
        "<1s".into()
    } else {
        format!("{seconds}s")
    }
}

/// Map only addresses generated by this SDK. Unknown addresses remain visible.
pub(crate) fn resource_label(address: &str) -> String {
    let label = match address {
        "docker_container.managed_gateway_runtime" | "openshell_podman_gateway.runtime" => {
            "gateway".to_owned()
        }
        "openshell_gateway_storage.runtime" => "gateway storage".to_owned(),
        "openshell_workspace.deployment" => "OpenShell workspace".to_owned(),
        _ => {
            // A web search is an API credential registered as
            // `<provider>-search-<credential hash>-<image scope>`. The default
            // label names the search provider; verbose retains the address.
            if let Some(provider) = address
                .strip_prefix("openshell_api.")
                .and_then(|name| name.split_once("_search_"))
                .map(|(provider, _)| provider)
                .filter(|provider| ["brave", "tavily"].contains(provider))
            {
                return terminal_text(&format!("web search/{provider}"));
            }
            if let Some(name) = address
                .strip_prefix("vllm_credential_storage.inference_")
                .and_then(|name| name.strip_suffix("_auth"))
            {
                return terminal_text(&format!("inference credentials/{name}"));
            }
            let mappings = [
                ("fabric_agent.", "agent runtime/"),
                ("terraform_data.agent_", "agent configuration/"),
                ("data.ollama_model.", "Ollama model/"),
                ("ollama_proxy_credential_storage.", "proxy credentials/"),
                ("docker_container.ollama_proxy_", "ollama proxy/"),
                ("docker_container.ollama_service_", "ollama/"),
                ("docker_volume.ollama_service_storage_", "model cache/"),
                (
                    "vllm_credential_storage.inference_",
                    "inference credentials/",
                ),
                (
                    "docker_container.inference_service_inference_",
                    "inference/",
                ),
                ("docker_volume.inference_storage_inference_", "model cache/"),
                ("openshell_sandbox.", "sandbox/"),
                ("openshell_inference.inference_", "provider/"),
                ("docker_image.", "image binding/"),
            ];
            mappings
                .iter()
                .find_map(|(prefix, kind)| {
                    address
                        .strip_prefix(prefix)
                        .map(|name| format!("{kind}{name}"))
                })
                .unwrap_or_else(|| address.to_owned())
        }
    };
    terminal_text(&label)
}

/// Object names and subnet derived from the saved deployment.
fn retained_objects(objects: &nemoclaw_sdk::RetainedObjects) -> String {
    let mut lines = vec![format!("engine     {}", objects.engine)];
    lines.extend(
        objects
            .volumes
            .iter()
            .map(|name| format!("volume     {name}")),
    );
    lines.extend(objects.networks.iter().map(|name| match &objects.subnet {
        Some(subnet) => format!("network    {name}, configured subnet {subnet}"),
        None => format!("network    {name}"),
    }));
    lines.extend(
        objects
            .containers
            .iter()
            .map(|name| format!("container  {name}")),
    );
    lines
        .iter()
        .map(|line| format!("      {}\n", terminal_text(line)))
        .collect()
}

fn action_label(actions: &[String]) -> String {
    if actions.is_empty() {
        "unspecified action".into()
    } else {
        actions
            .iter()
            .map(|action| terminal_text(action))
            .collect::<Vec<_>>()
            .join(" → ")
    }
}

fn styled_action(actions: &[String], palette: Palette) -> String {
    let tone = if actions.iter().any(|action| action == "delete") {
        Tone::Warning
    } else if actions.iter().all(|action| action == "create") {
        Tone::Success
    } else {
        Tone::Accent
    };
    palette.paint(&action_label(actions), tone)
}

fn result_resource_label(result: &OperationResult, address: &str) -> String {
    if let Some(source) = result.resource_sources.get(address) {
        let kind = "provider";
        format!(
            "{kind}/{} at {}",
            terminal_text(&source.name),
            terminal_text(&source.path)
        )
    } else {
        resource_label(address)
    }
}

fn operation(result: &OperationResult, context: &RenderContext) -> String {
    let planned = result.outcome == Outcome::Planned;
    let mut output = if planned {
        if !result.deferred.is_empty() {
            format!(
                "{}: {} known resource changes; some checks wait for apply\n",
                context.operation,
                result.changes.len()
            )
        } else if result.changes.is_empty() {
            "No resource changes planned.\n".into()
        } else {
            format!(
                "{}: {} OpenTofu resource{} would change.\n",
                context.operation,
                result.changes.len(),
                if result.changes.len() == 1 { "" } else { "s" }
            )
        }
    } else {
        let mut summary = format!(
            "{} complete · {}\n",
            context.operation,
            duration(context.started.elapsed())
        );
        if result.changes.is_empty() {
            summary.push_str(if result.outcome == Outcome::Destroyed {
                "Nothing to remove.\n"
            } else {
                "No resource changes.\n"
            });
        }
        summary
    };
    let tone = if !result.deferred.is_empty() {
        Tone::Warning
    } else if planned {
        Tone::Accent
    } else {
        Tone::Success
    };
    if let Some((heading, rest)) = output.split_once('\n') {
        output = format!("{}\n{rest}", context.output_palette.paint(heading, tone));
    }
    if let Some(connection) = &result.connection {
        output.push_str(&format!(
            "\nOpenShell gateway: {}\nOpenShell workspace: {}\n",
            connection.gateway_endpoint.as_deref().map_or_else(
                || format!(
                    "not published; forward a local port to the gateway pod, as {} describes",
                    documentation_url("docs/build-deploy/kubernetes.md")
                ),
                terminal_text
            ),
            terminal_text(&connection.workspace),
        ));
    }
    if !result.service_urls.is_empty() {
        output.push_str("\nService URLs:\n");
        for (sandbox, services) in &result.service_urls {
            for (service, url) in services {
                // The unnamed endpoint is the sandbox's own.
                let label = if service.is_empty() {
                    terminal_text(sandbox)
                } else {
                    format!("{}/{}", terminal_text(sandbox), terminal_text(service))
                };
                output.push_str(&format!("  {label}: {}\n", terminal_text(url)));
            }
        }
    }
    if !result.changes.is_empty() {
        output.push_str(if planned {
            "\nPlanned actions:\n"
        } else {
            "\nCompleted actions:\n"
        });
        let mut images = std::collections::BTreeMap::<Vec<String>, usize>::new();
        for change in &result.changes {
            if !context.verbose && change.resource.starts_with("docker_image.") {
                *images.entry(change.actions.clone()).or_default() += 1;
                continue;
            }
            let action = styled_action(&change.actions, context.output_palette);
            let label = result_resource_label(result, &change.resource);
            output.push_str(&format!("  {action}  {label}\n"));
            if context.verbose && label != change.resource {
                output.push_str(&format!("    {}\n", terminal_text(&change.resource)));
            }
            if let Some(reason) = &change.reason {
                output.push_str(&format!("    {}\n", terminal_text(reason)));
            }
            if change.resource.starts_with("openshell_sandbox.")
                && change.actions.iter().any(|action| action == "delete")
            {
                let warning = if planned {
                    "Deletes sandbox files and conversation history, except on mounted volumes."
                } else {
                    "Sandbox files and conversation history deleted, except on mounted volumes."
                };
                output.push_str(&format!(
                    "    {}\n",
                    context.output_palette.paint(warning, Tone::Warning)
                ));
            }
            if change.actions.iter().any(|action| action == "delete")
                && change.actions.iter().any(|action| action == "create")
            {
                output.push_str(&format!(
                    "    {}\n",
                    context.output_palette.paint(
                        "Replacement; service interruption may occur.",
                        Tone::Warning
                    )
                ));
            }
        }
        for (actions, count) in images {
            output.push_str(&format!(
                "  {}  {count} image binding{}\n",
                styled_action(&actions, context.output_palette),
                if count == 1 { "" } else { "s" }
            ));
        }
    }
    if planned && !result.discovery.is_empty() {
        output.push_str("\nDiscovery:\n");
        if !result.discovery.resources.is_empty() {
            let resources = &result.discovery.resources;
            let established = resources.iter().filter(|resource| resource.existed).count();
            let unchanged = resources
                .iter()
                .filter(|resource| resource.existed && resource.planned_actions == ["no-op"])
                .count();
            output.push_str(&format!(
                "  Resources: {established} established ({unchanged} unchanged, {} with planned changes); {} new.\n",
                established - unchanged, resources.len() - established,
            ));
            let refreshed = resources.iter().filter(|resource| resource.drifted).count();
            if refreshed > 0 {
                output.push_str(&format!("  Refresh differences: {refreshed} resource{}; may include computed metadata.\n", if refreshed == 1 { "" } else { "s" }));
            }
        }
        let catalogs: Vec<_> = result
            .discovery
            .observations
            .values()
            .filter_map(|observation| {
                if let nemoclaw_sdk::ReportedObservation::Discovery(
                    nemoclaw_sdk::DiscoveryObservation::Inference(observation),
                ) = observation
                {
                    Some(observation)
                } else {
                    None
                }
            })
            .collect();
        if !catalogs.is_empty() {
            let models: usize = catalogs.iter().map(|catalog| catalog.models.len()).sum();
            output.push_str(&format!(
                "  Model catalogs: {models} advertised model{}; inference unverified.\n",
                if models == 1 { "" } else { "s" }
            ));
        }
        if !result.discovery.credentials.is_empty() {
            let available = result
                .discovery
                .credentials
                .iter()
                .filter(|credential| {
                    credential.status == nemoclaw_sdk::discovery::ObservationStatus::Available
                })
                .count();
            output.push_str(&format!(
                "  Credential references: {available}/{} available.\n",
                result.discovery.credentials.len()
            ));
        }
        if context.verbose {
            for (name, observation) in &result.discovery.observations {
                use nemoclaw_sdk::{
                    PlanObservation as Plan, ReportedObservation as Observation,
                    discovery::ObservationStatus,
                };
                let status = match observation {
                    Observation::Discovery(value) => Some(value.status()),
                    Observation::Plan(Plan::RuntimeImage(value)) => Some(value.status),
                    Observation::Plan(Plan::Service { ready, .. }) => ready.map(|value| {
                        if value {
                            ObservationStatus::Available
                        } else {
                            ObservationStatus::Unavailable
                        }
                    }),
                    Observation::Plan(Plan::Unresolved { .. }) => None,
                };
                let label = match status {
                    Some(ObservationStatus::Available) => "observed",
                    Some(ObservationStatus::Unavailable) => "unavailable",
                    Some(ObservationStatus::Unknown) | None => "unverified",
                };
                output.push_str(&format!("  {}: {label}\n", terminal_text(name)));
            }
        }
    }
    if !result.retained.is_empty() {
        output.push_str("\nRetained resources:\n");
        for resource in &result.retained {
            let label = resource_label(resource);
            output.push_str(&format!("  {label}\n"));
            if context.verbose && label != *resource {
                output.push_str(&format!("    {}\n", terminal_text(resource)));
            }
            if let Some(objects) = result.expected_retained_objects.get(resource) {
                output.push_str("    Expected objects from saved configuration (unverified)\n");
                output.push_str(&retained_objects(objects));
            }
        }
        if !result.expected_retained_objects.is_empty() {
            output.push_str(&format!(
                "\nIf the network still exists, it reserves its subnet. To check which objects remain, refer to {}.\n",
                terminal_text(&nemoclaw_sdk::documentation_url(
                    "docs/build-deploy/state.md#finding-retained-docker-objects"
                ))
            ));
        }
    }
    if matches!(context.operation, "Destroy" | "Destroy plan")
        && result.changes.iter().any(|change| {
            change.resource.starts_with("docker_image.")
                && change.actions.iter().any(|action| action == "delete")
        })
    {
        output.push_str(if planned {
            "\nDownloaded images and local deployment state will be retained.\n"
        } else {
            "\nDownloaded images and local deployment state retained.\n"
        });
    }
    if !result.deferred.is_empty() {
        output.push_str("\nNot yet observed:\n");
        for reason in &result.deferred {
            output.push_str(&format!("  {}\n", terminal_text(reason)));
        }
    }
    if !result.unverified.is_empty() {
        output.push_str("\nUnverified checks:\n");
        for reason in &result.unverified {
            output.push_str(&format!("  {}\n", terminal_text(reason)));
        }
    }
    let osh = terminal_text(&format!("{} --", context.nemoclaw("osh")));
    let unavailable = result
        .connection
        .as_ref()
        .and_then(|connection| connection.openshell_cli_unavailable.as_deref());
    if let Some(reason) = unavailable {
        output.push_str(&format!("\nBundled OpenShell access unavailable: {}.\n  For supported standalone access, see {}.\n", terminal_text(reason), documentation_url("docs/agents-inference/interfaces.md#selecting-a-standalone-cli-for-bearer-token-gateways")));
    } else {
        if let Some(args) = result
            .connection
            .as_ref()
            .and_then(|connection| connection.openshell_registration.as_ref())
        {
            let args: Vec<_> = args.iter().map(|arg| shell_argument(arg)).collect();
            output.push_str(&format!(
                "\nOIDC gateway sign-in:\n  Register once: {}\n  Sign in again: {osh} gateway login\n",
                terminal_text(&format!("{osh} {}", args.join(" ")))
            ));
        }
        if !result.agents.is_empty() {
            output.push_str(&agent_invocation(result, planned, &osh));
        }
    }
    if planned {
        output.push_str("\nNo runtime resources changed.\n");
        if context.operation == "Plan"
            && !result.deferred.is_empty()
            && let Some(input) = &context.input
        {
            // `-` is standard input, where plan read the document; quoted as
            // a file's path, it would become `./-`.
            let input = Some(input.as_path()).filter(|input| *input != std::path::Path::new("-"));
            output.push_str(&format!(
                "Next: {}\n",
                context.follow_up_command("apply", input)
            ));
        }
    }
    if unavailable.is_none()
        && result.outcome == Outcome::Succeeded
        && !result.interfaces.is_empty()
    {
        output.push_str(&interface_access(result, &osh));
    }
    if result.outcome == Outcome::Succeeded {
        output.push_str("\nModel and agent responses were not tested.\n");
    }
    output
}

/// Concise, rail-aligned plan summary for `nemoclaw onboard` (non-verbose).
/// Mentions the saved configuration and state directory without exposing
/// OpenTofu internals or repeating the credential note from the receipt.
pub(crate) fn render_onboard_plan(
    result: &OperationResult,
    output_path: &std::path::Path,
    context: &RenderContext,
) -> String {
    let palette = context.output_palette;
    let rail = palette.paint("│", Tone::Muted);
    let diamond = palette.paint("◇", Tone::Accent);
    let label = |text: &str| palette.paint(&format!("{text:<9}"), Tone::Muted);
    let summary = if result.changes.is_empty() {
        "No changes needed".to_owned()
    } else {
        let mut parts = Vec::new();
        if result.changes.iter().any(|change| {
            matches!(
                change.resource.as_str(),
                "docker_container.managed_gateway_runtime" | "openshell_podman_gateway.runtime"
            )
        }) {
            parts.push("gateway");
        }
        if result
            .changes
            .iter()
            .any(|change| change.resource.starts_with("openshell_sandbox."))
        {
            parts.push("sandbox");
        }
        if result
            .changes
            .iter()
            .any(|change| change.resource.starts_with("fabric_agent."))
        {
            parts.push("agent");
        }
        if result.changes.iter().any(|change| {
            change
                .resource
                .starts_with("docker_container.inference_service_")
                || change
                    .resource
                    .starts_with("docker_container.ollama_service_")
        }) {
            parts.push("local model service");
        }
        let count = result.changes.len();
        let plural = if count == 1 { "" } else { "s" };
        if parts.is_empty() {
            format!("Ready to apply ({count} resource{plural})")
        } else {
            let joined = match parts.as_slice() {
                [only] => (*only).to_owned(),
                [first, second] => format!("{first} and {second}"),
                many => format!(
                    "{}, and {}",
                    many[..many.len() - 1].join(", "),
                    many[many.len() - 1]
                ),
            };
            format!("Will start {joined} ({count} resource{plural})")
        }
    };
    let mut output = format!(
        "  {rail}\n  {diamond} {} {summary}\n  {diamond} {} {} (state: {})\n",
        label("Plan"),
        label("Config"),
        terminal_text(&output_path.display().to_string()),
        terminal_text(&context.state_dir.display().to_string()),
    );
    context.append_warnings(&mut output);
    output
}

/// Concise, rail-aligned apply status for `nemoclaw onboard` (non-verbose),
/// without repeating the access commands when an interactive selector follows.
pub(crate) fn render_onboard_apply_summary(
    name: &str,
    result: &OperationResult,
    output_path: &std::path::Path,
    context: &RenderContext,
) -> String {
    let palette = context.output_palette;
    let rail = palette.paint("│", Tone::Muted);
    let dot = palette.paint("●", Tone::Success);
    let diamond = palette.paint("◇", Tone::Accent);
    let label = |text: &str| palette.paint(&format!("{text:<9}"), Tone::Muted);
    let name = terminal_text(name);
    let elapsed = duration(context.started.elapsed());
    let mut output = format!(
        "  {rail}\n  {dot} {name} is running ({elapsed})\n  {diamond} {} {} (state: {})\n",
        label("Config"),
        terminal_text(&output_path.display().to_string()),
        terminal_text(&context.state_dir.display().to_string()),
    );
    if let Some(connection) = &result.connection {
        let gateway = connection
            .gateway_endpoint
            .as_deref()
            .map(terminal_text)
            .unwrap_or_else(|| "not published (use port forward)".into());
        output.push_str(&format!(
            "  {diamond} {} {gateway} · workspace {}\n",
            label("Gateway"),
            terminal_text(&connection.workspace),
        ));
    }
    context.append_warnings(&mut output);
    output
}

/// Interactive access commands (`Terminal`, `Dashboard`, `Shell`, or fallback
/// `Invoke`) printed when the user chooses to exit and connect later.
pub(crate) fn render_onboard_access_commands(
    name: &str,
    result: &OperationResult,
    context: &RenderContext,
) -> String {
    use nemoclaw_sdk::SignIn;
    let palette = context.output_palette;
    let name = terminal_text(name);
    let osh = terminal_text(&format!("{} --", context.nemoclaw("osh")));
    let unavailable = result
        .connection
        .as_ref()
        .and_then(|connection| connection.openshell_cli_unavailable.as_deref());
    let mut output = String::new();
    if let Some(reason) = unavailable {
        output.push_str(&format!(
            "\n  Bundled OpenShell access unavailable: {}.\n  For standalone access, see {}.\n",
            terminal_text(reason),
            documentation_url(
                "docs/agents-inference/interfaces.md#selecting-a-standalone-cli-for-bearer-token-gateways"
            ),
        ));
    } else if !result.interfaces.is_empty() {
        output.push_str(&format!("\n  Start using {name}:\n"));
        // Show direct terminal UIs first (no port forward or token needed),
        // then browser dashboards / HTTP interfaces, then sandbox shell.
        for access in result
            .interfaces
            .iter()
            .filter(|access| access.terminal.is_some())
        {
            let sandbox = terminal_text(&access.sandbox);
            let interface = terminal_text(&access.interface);
            if let Some(command) = &access.terminal {
                let token_note = if access.sign_in == SignIn::TerminalCommand {
                    ""
                } else {
                    " (replace TOKEN with the token below)"
                };
                output.push_str(&format!(
                    "    Terminal ({sandbox}/{interface}):\n      {}{token_note}\n",
                    palette.paint(
                        &format!(
                            "{osh} sandbox exec -n {sandbox} --tty -- {}",
                            terminal_text(command)
                        ),
                        Tone::Accent
                    ),
                ));
            }
        }
        for access in result.interfaces.iter().filter(|access| {
            access.port.is_some() && (access.interface != "terminal" || access.terminal.is_none())
        }) {
            let sandbox = terminal_text(&access.sandbox);
            let interface = terminal_text(&access.interface);
            if let Some(port) = access.port {
                output.push_str(&format!(
                    "    Dashboard ({sandbox}/{interface} on port {port}):\n      Forward:  {}\n",
                    palette.paint(
                        &format!(
                            "{osh} forward service {sandbox} --target-port {port} --local 127.0.0.1:{port}"
                        ),
                        Tone::Accent
                    ),
                ));
                if let Some(path) = &access.token_path {
                    output.push_str(&format!(
                        "      Token:    {osh} sandbox exec -n {sandbox} --no-tty -- cat {}\n",
                        terminal_text(path),
                    ));
                }
                match access.sign_in {
                    SignIn::TokenInUrlFragment => output.push_str(&format!(
                        "      Open:     http://127.0.0.1:{port}/#token=TOKEN (replace TOKEN with the token)\n"
                    )),
                    SignIn::BearerToken => output.push_str(
                        "      Auth:     send Authorization: Bearer TOKEN\n",
                    ),
                    SignIn::None => {
                        output.push_str(&format!("      Open:     http://127.0.0.1:{port}\n"))
                    }
                    SignIn::TerminalCommand | SignIn::AdapterDocumented => {}
                }
            }
        }
        if let Some(sandbox) = result.agents.keys().next() {
            let sandbox = terminal_text(sandbox);
            output.push_str(&format!(
                "    Shell:\n      {}\n",
                palette.paint(
                    &format!("{osh} sandbox connect {}", shell_argument(&sandbox)),
                    Tone::Accent
                ),
            ));
        }
    } else if !result.agents.is_empty() {
        output.push_str(&agent_invocation(result, false, &osh));
    }
    output
}

/// Concise, rail-aligned apply summary for `nemoclaw onboard` (non-verbose),
/// leading with interactive ways to start using the deployed agent.
pub(crate) fn render_onboard_apply(
    name: &str,
    result: &OperationResult,
    output_path: &std::path::Path,
    context: &RenderContext,
) -> String {
    let mut output = render_onboard_apply_summary(name, result, output_path, context);
    output.push_str(&render_onboard_access_commands(name, result, context));
    output
}

/// The `osh` command that invokes each agent whose runtime the state records. A
/// plan lists the runtimes the last apply left, which its changes may replace,
/// and prints nothing when the state records none, such as before any apply.
fn agent_invocation(result: &OperationResult, planned: bool, osh: &str) -> String {
    let invocable = result
        .agents
        .values()
        .any(|agent| agent.runtime_id.is_some());
    if planned && !invocable {
        return String::new();
    }
    let mut output = String::from(if planned {
        "\nAgents, as last applied:\n"
    } else {
        "\nAgents:\n"
    });
    for (sandbox, agent) in &result.agents {
        let sandbox = terminal_text(sandbox);
        let name = terminal_text(&agent.agent);
        match &agent.runtime_id {
            Some(runtime) => {
                let runtime = terminal_text(runtime);
                output.push_str(&format!(
                    "  {sandbox}: agent {name}, runtime {runtime}\n    Invoke:   {osh} sandbox exec -n {} --no-tty -- fabric-agent-ctl invoke --agent {} --runtime-id {} --input FILE\n",
                    shell_argument(&sandbox), shell_argument(&name), shell_argument(&runtime),
                ));
            }
            None => output.push_str(&format!("  {sandbox}: agent {name}, no runtime recorded\n")),
        }
    }
    if invocable {
        output.push_str(&format!(
            "  FILE is a file in the sandbox holding one JSON value, such as a prompt string; --input - reads it from stdin. {} describes a first request and its result. A request can incur inference charges and change conversation history.\n",
            documentation_url("docs/agents-inference/agents.md"),
        ));
    }
    output
}

/// How to reach each enabled interface: the `osh` commands a person runs.
/// Only the person's own retrieval command discloses a token.
fn interface_access(result: &OperationResult, osh: &str) -> String {
    use nemoclaw_sdk::SignIn;
    let mut output = String::from("\nAgent interfaces:\n");
    for access in &result.interfaces {
        let sandbox = terminal_text(&access.sandbox);
        let interface = terminal_text(&access.interface);
        match access.port {
            Some(port) => {
                output.push_str(&format!("  {sandbox}/{interface} on port {port}\n"));
                output.push_str(&format!(
                    "    Forward:  {osh} forward service {sandbox} --target-port {port} --local 127.0.0.1:{port}\n"
                ));
            }
            None => output.push_str(&format!("  {sandbox}/{interface}\n")),
        }
        let token = matches!(
            access.sign_in,
            SignIn::TokenInUrlFragment | SignIn::BearerToken
        );
        match &access.token_path {
            Some(path) => output.push_str(&format!(
                "    Token:    {osh} sandbox exec -n {sandbox} --no-tty -- cat {}\n",
                terminal_text(path)
            )),
            None if token => output.push_str(
                "    Token:    unavailable; the deployment state records no runtime ID for this agent\n",
            ),
            None => {}
        }
        let port = access
            .port
            .map_or("PORT".to_owned(), |port| port.to_string());
        output.push_str(&match access.sign_in {
            SignIn::TokenInUrlFragment => format!(
                "    Sign in:  open http://127.0.0.1:{port}/#token=TOKEN, replacing TOKEN with the token\n"
            ),
            SignIn::BearerToken => "    Sign in:  send the header Authorization: Bearer TOKEN, replacing TOKEN with the token\n".into(),
            SignIn::None => "    Sign in:  none; anyone who can reach the forward can use it\n".into(),
            SignIn::TerminalCommand => "    Sign in:  the Terminal command reads the runtime's credential itself\n".into(),
            SignIn::AdapterDocumented => "    Sign in:  see the adapter's documentation\n".into(),
        });
        if let Some(command) = &access.terminal {
            let token = if access.sign_in == SignIn::TerminalCommand {
                ""
            } else {
                ", replacing TOKEN with the token"
            };
            output.push_str(&format!(
                "    Terminal: {osh} sandbox exec -n {sandbox} --tty -- {}{token}\n",
                terminal_text(command)
            ));
        }
    }
    if !result.interfaces.is_empty() {
        output.push_str(&format!(
            "  The agent's own tools can read these tokens and reach these ports; see {}.\n",
            documentation_url("docs/agents-inference/interfaces.md"),
        ));
    }
    output
}

fn error_in_chain<'a, T: std::error::Error + 'static>(
    error: &'a (dyn std::error::Error + 'static),
) -> Option<&'a T> {
    let mut current = Some(error);
    while let Some(error) = current {
        if let Some(error) = error.downcast_ref::<T>() {
            return Some(error);
        }
        current = error.source();
    }
    None
}

fn binds_another_deployment(error: &(dyn std::error::Error + 'static)) -> bool {
    matches!(
        error_in_chain::<Error>(error),
        Some(Error::Conflict(message)) if *message == nemoclaw_sdk::STATE_BOUND_ELSEWHERE
    )
}

/// The state directory to retry in when `state_dir` holds another deployment:
/// a sibling directory, under any name, that already holds the deployment
/// `uid` names, or else the first numbered sibling, such as `.nemoclaw-2`,
/// that doesn't exist yet. Numbered siblings are preferred over other names,
/// and ties go to the lowest name. A copy, such as `.nemoclaw.bak`, is never
/// chosen: its bindings may be stale.
fn separate_state_dir(state_dir: &std::path::Path, uid: Option<&str>) -> PathBuf {
    let Some(name) = state_dir.file_name() else {
        return state_dir.join(".nemoclaw");
    };
    let name = name.to_string_lossy();
    if let Some(uid) = uid {
        let numbered = |candidate: &std::path::Path| {
            candidate
                .file_name()
                .map(|file| file.to_string_lossy())
                .and_then(|file| file.strip_prefix(&format!("{name}-")).map(str::to_owned))
                .and_then(|number| number.parse::<u32>().ok())
        };
        let parent = state_dir
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or(std::path::Path::new("."));
        let mut holders: Vec<PathBuf> = std::fs::read_dir(parent)
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
            .map(|entry| state_dir.with_file_name(entry.file_name()))
            .filter(|candidate| candidate != state_dir)
            .filter(|candidate| !is_copy(candidate))
            .filter(|candidate| state_uid(candidate).as_deref() == Some(uid))
            .collect();
        holders.sort_by(|left, right| {
            let key = |path: &PathBuf| (numbered(path).is_none(), numbered(path), path.clone());
            key(left).cmp(&key(right))
        });
        if let Some(holder) = holders.into_iter().next() {
            return holder;
        }
    }
    (2..)
        .map(|number| state_dir.with_file_name(format!("{name}-{number}")))
        .find(|candidate| !candidate.exists())
        .expect("an unused state directory name")
}

/// Whether `dir` is named like a copy of a directory, such as `.nemoclaw.bak`
/// or `.nemoclaw~`.
fn is_copy(dir: &std::path::Path) -> bool {
    let name = dir
        .file_name()
        .map(|name| name.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    name.ends_with('~')
        || [".bak", ".backup", ".old", ".orig", ".copy", ".save", ".tmp"]
            .iter()
            .any(|suffix| name.ends_with(suffix))
}

/// The deployment UID recorded in a state directory.
fn state_uid(state_dir: &std::path::Path) -> Option<String> {
    let bytes = std::fs::read(state_dir.join("intent.json")).ok()?;
    let intent = serde_json::from_slice::<serde_json::Value>(&bytes).ok()?;
    intent["document"]["metadata"]["uid"]
        .as_str()
        .map(str::to_owned)
}

/// The `metadata.uid` of a deployment YAML file.
fn document_uid(path: &std::path::Path) -> Option<String> {
    let file = std::fs::File::open(path).ok()?;
    let document = nemoclaw_sdk::config::parse_yaml_value(file).ok()?;
    document["metadata"]["uid"].as_str().map(str::to_owned)
}

pub(crate) fn error_exit_code(error: &(dyn std::error::Error + 'static)) -> u8 {
    if matches!(error_in_chain::<Error>(error), Some(Error::Cancelled)) {
        130
    } else {
        1
    }
}

pub(crate) fn render_output_error(
    error: &(dyn std::error::Error + 'static),
    context: &RenderContext,
) -> String {
    format!(
        "{} completed, but its result could not be reported.\n{}\n",
        context.operation,
        diagnostic_text(&error.to_string())
    )
}

fn diagnostic_text(value: &str) -> String {
    value
        .lines()
        .map(terminal_text)
        .collect::<Vec<_>>()
        .join("\n")
}

pub(crate) fn render_error(
    error: &(dyn std::error::Error + 'static),
    format: OutputFormat,
    context: &RenderContext,
) -> String {
    let sdk = error_in_chain::<Error>(error);
    let interrupted = matches!(sdk, Some(Error::Cancelled));
    let message = if interrupted {
        "Operation interrupted.".into()
    } else {
        diagnostic_text(&error.to_string())
    };
    let mut details = serde_json::json!({
        "outcome": if interrupted { "interrupted" } else { "failed" },
        "operation": context.operation,
        "stateDirectory": context.state_dir,
        "error": { "message": message },
    });
    if let Some(error) = error_in_chain::<nemoclaw_sdk::config::ConfigError>(error) {
        details["error"]["diagnostics"] = serde_json::json!(error.diagnostics());
    }
    context.add_warnings(&mut details);
    if let Some(input) = &context.input {
        details["input"] = serde_json::json!(input);
    }
    let remaining = match sdk {
        _ if !context.mutation_started.load(Ordering::Relaxed)
            && matches!(context.operation, "Apply" | "Destroy") =>
        {
            "No runtime resources changed."
        }
        Some(Error::SandboxStartup { .. }) => "Resources retained; sandbox startup failed.",
        Some(Error::Execution {
            uncreated: Some(_), ..
        }) if context.operation == "Apply" => {
            "OpenShell rejected the failed sandbox creates as invalid, so they created nothing. Resources applied earlier remain in the saved state; correct the configuration and apply again, or run destroy."
        }
        _ if matches!(context.operation, "Apply" | "Destroy") => {
            "Resource state is not confirmed. Changes may already have been made; preserve the deployment state directory."
        }
        _ => "",
    };
    if !remaining.is_empty() {
        details["remainingState"] = serde_json::json!(remaining);
    }
    let help = match sdk {
        Some(Error::SandboxStartup { .. }) => Some(Cow::Borrowed(
            "Inspect the sandbox with OpenShell using this deployment's gateway and workspace; collect gateway and supervisor logs before cleanup.",
        )),
        Some(Error::Conflict(nemoclaw_sdk::STATE_BOUND_ELSEWHERE))
            if context.holds_deployment_of(context.input.as_deref()) =>
        {
            Some(Cow::Borrowed(
                "This state directory holds this deployment, with the same metadata.uid, under a different gateway kind. Restore the gateway kind it was created with; to deploy separately instead, set a new metadata.uid, then plan with its own state directory.",
            ))
        }
        Some(Error::Conflict(nemoclaw_sdk::STATE_BOUND_ELSEWHERE)) => Some(Cow::Owned(format!(
            "This state directory holds a deployment with a different UID or gateway kind. To create a separate deployment, plan this YAML with its own state directory{}; to change the existing deployment, use the YAML that created it.",
            if context.detail == Detail::Concise {
                ", as Retry shows".to_owned()
            } else {
                format!(
                    ": {}",
                    context.retry_command(error, "plan", context.input.as_deref())
                )
            }
        ))),
        Some(Error::DockerModelUpdateRefused { service }) => Some(Cow::Owned(format!(
            "To replace the running model container, set spec.services.{service}.updatePolicy: Recreate and apply again; the model is unavailable until the replacement starts. See {}.",
            documentation_url(
                "docs/agents-inference/inference.md#setting-container-limits-and-update-policy"
            ),
        ))),
        _ => None,
    };
    if let Some(help) = &help {
        details["help"] = serde_json::json!(help);
    }
    match format {
        OutputFormat::Json => format!(
            "{}\n",
            serde_json::to_string_pretty(&details).expect("JSON values serialize")
        ),
        OutputFormat::Text if context.detail == Detail::Concise => render_concise_error(
            error,
            &message,
            interrupted,
            remaining,
            help.as_deref(),
            context,
        ),
        OutputFormat::Text => {
            let mut output = format!(
                "{} {} · {}\n",
                context.operation,
                if interrupted { "interrupted" } else { "failed" },
                duration(context.started.elapsed())
            );
            output = context.error_palette.paint(
                &output,
                if interrupted {
                    Tone::Warning
                } else {
                    Tone::Error
                },
            );
            if let Some(input) = &context.input {
                output.push_str(&format!(
                    "Input: {}\n",
                    terminal_text(&input.display().to_string())
                ));
            }
            output.push_str(&format!(
                "State: {}\n\n{message}\n",
                terminal_text(&context.state_dir.display().to_string())
            ));
            if !remaining.is_empty() {
                output.push_str(&format!("\n{remaining}\n"));
            }
            if let Some(help) = help {
                output.push_str(&format!("\n{}\n", terminal_text(&help)));
            }
            context.append_warnings(&mut output);
            output
        }
    }
}

/// Rail-aligned error output for `Detail::Concise` (`nemoclaw onboard`),
/// stripping internal OpenTofu wrapper headers while preserving the cause,
/// remaining-state guidance, saved file path, and retry command.
fn render_concise_error(
    error: &(dyn std::error::Error + 'static),
    message: &str,
    interrupted: bool,
    remaining: &str,
    help: Option<&str>,
    context: &RenderContext,
) -> String {
    let palette = context.error_palette;
    let rail = palette.paint("│", Tone::Muted);
    let diamond = palette.paint("◇", Tone::Accent);
    let label = |text: &str| palette.paint(&format!("{text:<9}"), Tone::Muted);
    let name = context
        .deployment_name
        .as_deref()
        .map(terminal_text)
        .unwrap_or_else(|| "your agent".into());
    let elapsed = duration(context.started.elapsed());
    let (marker, heading) = if interrupted {
        (
            palette.paint("!", Tone::Warning),
            format!("{} interrupted ({elapsed})", context.operation),
        )
    } else {
        let action = match context.operation {
            "Plan" => "prepare",
            "Apply" => "start",
            _ => "run",
        };
        (
            palette.paint("✗", Tone::Error),
            format!("Couldn't {action} {name} ({elapsed})"),
        )
    };
    let mut output = format!("  {rail}\n  {marker} {heading}\n");
    let summary = concise_error_message(message);
    if !summary.is_empty() {
        for line in summary.lines() {
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                output.push_str(&format!("    {trimmed}\n"));
            }
        }
    }
    if !remaining.is_empty() {
        output.push_str(&format!(
            "    {}\n",
            palette.paint(remaining, Tone::Warning)
        ));
    }
    if let Some(help) = help {
        output.push_str(&format!("    {}\n", terminal_text(help)));
    }
    if let Some(input) = &context.input {
        let retry_op = match context.operation {
            "Plan" => "plan",
            "Apply" => "apply",
            _ => "apply",
        };
        output.push_str(&format!(
            "  {diamond} {} {} (saved; state: {})\n  {diamond} {} {}\n",
            label("Config"),
            terminal_text(&input.display().to_string()),
            terminal_text(&context.state_dir.display().to_string()),
            label("Retry"),
            palette.paint(
                &context.retry_command(error, retry_op, Some(input)),
                Tone::Accent
            ),
        ));
    }
    context.append_warnings(&mut output);
    output
}

/// Drops internal OpenTofu wrapper headers when a human-readable detail line
/// follows, and trims redundant prerequisite prefixes.
fn concise_error_message(message: &str) -> String {
    let body = if let Some((first, rest)) = message.split_once('\n')
        && (first.starts_with("OpenTofu plan failed:")
            || first.starts_with("OpenTofu apply failed:"))
        && !rest.trim().is_empty()
    {
        rest.trim()
    } else {
        message.trim()
    };
    let body = body
        .strip_prefix("The selected engine does not meet gateway prerequisites: ")
        .unwrap_or(body);
    let mut chars = body.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    use serde_json::{Value, json};

    #[test]
    fn a_conflict_retry_finds_this_deployments_state_under_any_sibling_name() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join(".nemoclaw");
        let intent = |uid: &str| json!({"document": {"metadata": {"uid": uid}}}).to_string();
        for (sibling, uid) in [(".nemoclaw", "other"), (".nemoclaw-first", "mine")] {
            std::fs::create_dir_all(dir.path().join(sibling)).unwrap();
            std::fs::write(dir.path().join(sibling).join("intent.json"), intent(uid)).unwrap();
        }
        assert_eq!(
            separate_state_dir(&state, Some("mine")),
            dir.path().join(".nemoclaw-first")
        );
    }

    #[test]
    fn a_conflict_retry_prefers_a_numbered_sibling_over_a_backup_copy() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join(".nemoclaw");
        let intent = |uid: &str| json!({"document": {"metadata": {"uid": uid}}}).to_string();
        for (sibling, uid) in [
            (".nemoclaw", "other"),
            (".nemoclaw.bak", "mine"),
            (".nemoclaw-10", "mine"),
            (".nemoclaw-3", "mine"),
        ] {
            std::fs::create_dir_all(dir.path().join(sibling)).unwrap();
            std::fs::write(dir.path().join(sibling).join("intent.json"), intent(uid)).unwrap();
        }
        assert_eq!(
            separate_state_dir(&state, Some("mine")),
            dir.path().join(".nemoclaw-3")
        );
    }

    #[test]
    fn a_conflict_retry_never_points_at_a_backup_copy() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join(".nemoclaw");
        let intent = |uid: &str| json!({"document": {"metadata": {"uid": uid}}}).to_string();
        for (sibling, uid) in [
            (".nemoclaw", "other"),
            (".nemoclaw.bak", "mine"),
            (".nemoclaw-first.old", "mine"),
            (".nemoclaw.orig", "mine"),
            (".nemoclaw~", "mine"),
        ] {
            std::fs::create_dir_all(dir.path().join(sibling)).unwrap();
            std::fs::write(dir.path().join(sibling).join("intent.json"), intent(uid)).unwrap();
        }
        // A copy's bindings may be stale, so retry in a fresh directory.
        assert_eq!(
            separate_state_dir(&state, Some("mine")),
            dir.path().join(".nemoclaw-2")
        );
    }

    #[test]
    fn a_gateway_kind_change_is_not_retried_in_a_separate_state_directory() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join(".nemoclaw");
        std::fs::create_dir_all(&state).unwrap();
        let intent = json!({"document": {"metadata": {"name": "demo", "uid": "same"}}});
        std::fs::write(state.join("intent.json"), intent.to_string()).unwrap();
        let yaml = dir.path().join("deployment.yaml");
        std::fs::write(&yaml, "metadata:\n  uid: same\n").unwrap();
        let state_arg = state.display().to_string();
        let yaml_arg = yaml.display().to_string();
        let cli = Cli::try_parse_from([
            "nemoclaw",
            "--verbose",
            "--state-dir",
            &state_arg,
            "plan",
            &yaml_arg,
        ])
        .unwrap();
        let context = RenderContext::new(&cli);
        let error = Error::Conflict(nemoclaw_sdk::STATE_BOUND_ELSEWHERE);
        let rendered = render_error(&error, OutputFormat::Text, &context);
        assert!(!rendered.contains(".nemoclaw-2"), "{rendered}");
        assert!(rendered.contains("same metadata.uid"), "{rendered}");
        assert!(rendered.contains("gateway kind"), "{rendered}");
        assert!(
            !context
                .retry_command(&error, "plan", Some(&yaml))
                .contains(".nemoclaw-2")
        );
    }

    #[test]
    fn the_existing_deployment_notice_names_it_and_a_separate_state_directory() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join(".nemoclaw");
        std::fs::create_dir_all(&state).unwrap();
        let intent = json!({"document": {"metadata": {"name": "demo", "uid": "a"}}});
        std::fs::write(state.join("intent.json"), intent.to_string()).unwrap();
        let state_arg = state.display().to_string();
        let cli = Cli::try_parse_from(["nemoclaw", "--state-dir", &state_arg, "onboard"]).unwrap();
        let notice = RenderContext::new(&cli)
            .existing_deployment_notice(None, std::path::Path::new("deployment.yaml"))
            .unwrap();
        assert!(notice.contains("belongs to deployment demo"), "{notice}");
        assert!(
            notice.contains("press Esc and run: nemoclaw onboard --state-dir"),
            "{notice}"
        );
        assert!(notice.contains(".nemoclaw-2"), "{notice}");
        assert!(!notice.contains("Ctrl+C"), "{notice}");

        std::fs::remove_file(state.join("intent.json")).unwrap();
        assert!(
            RenderContext::new(&cli)
                .existing_deployment_notice(None, std::path::Path::new("deployment.yaml"))
                .is_none()
        );
    }

    #[test]
    fn a_conflict_retry_reuses_the_sibling_state_that_holds_this_deployment() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join(".nemoclaw");
        let intent = |uid: &str| json!({"document": {"metadata": {"uid": uid}}}).to_string();
        for (sibling, uid) in [(".nemoclaw", "other"), (".nemoclaw-2", "mine")] {
            std::fs::create_dir_all(dir.path().join(sibling)).unwrap();
            std::fs::write(dir.path().join(sibling).join("intent.json"), intent(uid)).unwrap();
        }
        let yaml = dir.path().join("deployment.yaml");
        std::fs::write(&yaml, "metadata:\n  uid: mine\n").unwrap();
        assert_eq!(
            separate_state_dir(&state, document_uid(&yaml).as_deref()),
            dir.path().join(".nemoclaw-2")
        );
        std::fs::write(&yaml, "metadata:\n  uid: new\n").unwrap();
        assert_eq!(
            separate_state_dir(&state, document_uid(&yaml).as_deref()),
            dir.path().join(".nemoclaw-3")
        );
        assert_eq!(
            separate_state_dir(&state, None),
            dir.path().join(".nemoclaw-3")
        );
    }

    fn render(args: &[&str], result: Value) -> String {
        let cli = Cli::try_parse_from(args).unwrap();
        super::render(
            CommandResult::Operation(serde_json::from_value(result).unwrap()),
            cli.command.output_format(),
            &RenderContext::new(&cli),
        )
        .unwrap()
    }

    fn authored(path: &str) -> String {
        let cli = Cli::try_parse_from(["nemoclaw", "onboard"]).unwrap();
        super::render(
            CommandResult::Authored {
                path: Some(path.into()),
            },
            OutputFormat::Text,
            &RenderContext::new(&cli),
        )
        .unwrap()
    }

    #[test]
    fn saving_names_the_exact_plan_and_apply_commands() {
        let text = authored("deployment.yaml");
        assert!(
            text.contains("\n    nemoclaw plan deployment.yaml\n"),
            "{text}"
        );
        assert!(
            text.contains("\n    nemoclaw apply deployment.yaml\n"),
            "{text}"
        );
        assert!(
            text.contains("pulls images and starts containers"),
            "{text}"
        );
    }

    #[test]
    fn a_terminal_gets_a_styled_save_message_with_the_same_words() {
        let cli = Cli::try_parse_from(["nemoclaw", "onboard"]).unwrap();
        let mut context = RenderContext::new(&cli);
        let plain = authored("deployment.yaml");
        context.output_palette = Palette { enabled: true };
        let styled = super::render(
            CommandResult::Authored {
                path: Some("deployment.yaml".into()),
            },
            OutputFormat::Text,
            &context,
        )
        .unwrap();
        assert!(styled.contains('\x1b'), "{styled:?}");
        assert!(styled.contains("\x1b[38;2;118;185;0mnemoclaw plan deployment.yaml\x1b[0m"));
        assert!(styled.contains("\x1b[2mApply pulls images"));
        let stripped = styled
            .replace("\x1b[38;2;118;185;0m", "")
            .replace("\x1b[2m", "")
            .replace("\x1b[0m", "");
        assert_eq!(stripped, plain);
    }

    #[test]
    fn saved_paths_are_quoted_so_the_commands_run_as_printed() {
        let text = authored("my dir/it's.yaml");
        assert!(
            text.contains("nemoclaw plan 'my dir/it'\\''s.yaml'\n"),
            "{text}"
        );
        assert!(
            text.contains("nemoclaw apply 'my dir/it'\\''s.yaml'\n"),
            "{text}"
        );
        let text = authored("-odd.yaml");
        assert!(text.contains("nemoclaw plan ./-odd.yaml\n"), "{text}");
        assert!(!authored("a\u{1b}[2J.yaml").contains('\u{1b}'));
    }

    #[test]
    fn warnings_survive_hidden_progress_and_successful_or_failed_json_output() {
        let message = "Service qwen relies on NetworkPolicy enforcement.\u{1b}[2J";
        for command in ["plan", "apply"] {
            let cli = Cli::try_parse_from(["nemoclaw", "--progress", "off", command, "model.yaml"])
                .unwrap();
            let context = RenderContext::new(&cli);
            let progress = context.progress(Arc::new(|_| {}));
            progress(nemoclaw_sdk::Progress::Warning {
                message: message.into(),
            });
            progress(nemoclaw_sdk::Progress::Warning {
                message: message.into(),
            });
            let result: OperationResult = serde_json::from_value(json!({"outcome":if command == "plan" {"planned"} else {"succeeded"}, "changes":[]})).unwrap();
            let text = super::render(
                CommandResult::Operation(Box::new(result.clone())),
                OutputFormat::Text,
                &context,
            )
            .unwrap();
            assert!(text.contains("NetworkPolicy"), "{text}");
            assert!(!text.contains('\u{1b}'));
            let machine: Value = serde_json::from_str(
                &super::render(
                    CommandResult::Operation(Box::new(result)),
                    OutputFormat::Json,
                    &context,
                )
                .unwrap(),
            )
            .unwrap();
            assert_eq!(machine["warnings"], json!([message]));
            let error = Error::Bundle("bundle unavailable");
            let failed = render_error(&error, OutputFormat::Text, &context);
            assert!(failed.contains("NetworkPolicy"));
            assert!(!failed.contains('\u{1b}'));
            let failed: Value =
                serde_json::from_str(&render_error(&error, OutputFormat::Json, &context)).unwrap();
            assert_eq!(failed["warnings"], json!([message]));
        }
    }

    fn interfaces() -> Value {
        json!([
            {"sandbox": "assistant", "interface": "dashboard", "port": 18789,
             "tokenPath": "/sandbox/artifacts/.fabric/openclaw/runtimes/rt-1/interfaces/dashboard.token",
             "signIn": "token_in_url_fragment",
             "terminal": "openclaw tui --url ws://127.0.0.1:18789 --token TOKEN"},
            {"sandbox": "reviewer", "interface": "api", "port": 8642,
             "tokenPath": "/sandbox/artifacts/.fabric/hermes/runtimes/rt-2/interfaces/api.token",
             "signIn": "bearer_token"},
            {"sandbox": "reviewer", "interface": "dashboard", "port": 9119, "signIn": "none"},
            {"sandbox": "reviewer", "interface": "terminal", "signIn": "terminal_command",
             "terminal": "/opt/fabric/bin/python -m nemo_fabric_adapters.hermes.terminal --connection /sandbox/artifacts/.fabric/state/nvidia.fabric.hermes/main/interfaces/tui.json"}
        ])
    }

    /// After apply, each enabled interface gets its forward, the command that
    /// reads its token, its sign-in, and the command that opens its terminal UI
    /// if it has one, through `nemoclaw osh`.
    /// The output names where the token is, never a token.
    #[test]
    fn apply_output_tells_how_to_reach_each_interface() {
        let connection = json!({"gatewayEndpoint": "http://127.0.0.1:17671", "workspace": "nc-1234567890abcdef"});
        let result = json!({"outcome": "succeeded", "changes": [], "connection": connection, "interfaces": interfaces()});
        let text = render(&["nemoclaw", "apply", "deployment.yaml"], result.clone());
        let lines: Vec<&str> = text.lines().map(str::trim).collect();
        for expected in [
            "Forward: nemoclaw osh -- forward service assistant --target-port 18789 --local 127.0.0.1:18789",
            "Token: nemoclaw osh -- sandbox exec -n assistant --no-tty -- cat /sandbox/artifacts/.fabric/openclaw/runtimes/rt-1/interfaces/dashboard.token",
            "Sign in: open http://127.0.0.1:18789/#token=TOKEN, replacing TOKEN with the token",
            "Terminal: nemoclaw osh -- sandbox exec -n assistant --tty -- openclaw tui --url ws://127.0.0.1:18789 --token TOKEN, replacing TOKEN with the token",
            "Forward: nemoclaw osh -- forward service reviewer --target-port 8642 --local 127.0.0.1:8642",
            "Token: nemoclaw osh -- sandbox exec -n reviewer --no-tty -- cat /sandbox/artifacts/.fabric/hermes/runtimes/rt-2/interfaces/api.token",
            "Sign in: send the header Authorization: Bearer TOKEN, replacing TOKEN with the token",
            "Forward: nemoclaw osh -- forward service reviewer --target-port 9119 --local 127.0.0.1:9119",
            "Sign in: none; anyone who can reach the forward can use it",
            // Hermes's attach helper reads its token itself.
            "Terminal: nemoclaw osh -- sandbox exec -n reviewer --tty -- /opt/fabric/bin/python -m nemo_fabric_adapters.hermes.terminal --connection /sandbox/artifacts/.fabric/state/nvidia.fabric.hermes/main/interfaces/tui.json",
        ] {
            assert!(
                lines
                    .iter()
                    .any(|line| line.split_whitespace().collect::<Vec<_>>().join(" ") == expected),
                "missing {expected:?}:\n{text}"
            );
        }
        // Only the two interfaces with a token get a command that reads one,
        // and only OpenClaw's dashboard and Hermes's terminal a terminal
        // command.
        assert_eq!(text.matches("--no-tty -- cat").count(), 2, "{text}");
        assert_eq!(text.matches("Terminal:").count(), 2, "{text}");
        assert!(
            text.contains("reach these ports; see https://github.com/NVIDIA/NemoClaw/blob/")
                && text.contains("/docs/agents-inference/interfaces.md."),
            "{text}"
        );
        let machine: Value = serde_json::from_str(&render(
            &["nemoclaw", "apply", "deployment.yaml", "-o", "json"],
            result,
        ))
        .unwrap();
        assert_eq!(machine["interfaces"], interfaces());
    }

    /// A managed cluster gateway without `expose` has no address: clients
    /// reach it through a port forward of their own, and JSON results leave
    /// the endpoint out.
    #[test]
    fn an_unpublished_cluster_gateway_points_to_a_port_forward() {
        let connection = json!({"workspace": "nc-1234567890abcdef"});
        let result = json!({"outcome": "succeeded", "changes": [], "connection": connection, "interfaces": interfaces()});
        let text = render(&["nemoclaw", "apply", "deployment.yaml"], result.clone());
        assert!(
            text.contains("OpenShell gateway: not published; forward a local port to the gateway pod, as https://github.com/NVIDIA/NemoClaw/blob/")
                && text.contains("/docs/build-deploy/kubernetes.md describes\n"),
            "{text}"
        );
        let machine: Value = serde_json::from_str(&render(
            &["nemoclaw", "apply", "deployment.yaml", "-o", "json"],
            result,
        ))
        .unwrap();
        assert_eq!(machine["connection"], connection);
    }

    fn agents() -> Value {
        json!({
            "assistant": {"agent": "main", "runtimeId": "rt-1"},
            "reviewer": {"agent": "critic"}
        })
    }

    /// Before any apply records a runtime, a plan lists no agents as last
    /// applied; apply still says which agent has none.
    #[test]
    fn plan_omits_agents_until_a_runtime_is_recorded() {
        let agents = json!({"assistant": {"agent": "main"}});
        let plan = render(
            &["nemoclaw", "plan", "deployment.yaml"],
            json!({"outcome": "planned", "changes": [], "agents": agents}),
        );
        assert!(!plan.contains("assistant"), "{plan}");
        let apply = render(
            &["nemoclaw", "apply", "deployment.yaml"],
            json!({"outcome": "succeeded", "changes": [], "agents": agents}),
        );
        assert!(
            apply.contains("\nAgents:\n  assistant: agent main, no runtime recorded\n"),
            "{apply}"
        );
    }

    /// Plan and apply print the command that invokes each agent with a recorded
    /// runtime through `nemoclaw osh`, and
    /// say which agent has none; JSON carries the same facts under `agents`.
    #[test]
    fn plan_and_apply_output_tells_how_to_invoke_each_agent() {
        let connection = json!({"gatewayEndpoint": "http://127.0.0.1:17671", "workspace": "nc-1234567890abcdef"});
        for (command, outcome) in [("plan", "planned"), ("apply", "succeeded")] {
            let result = json!({"outcome": outcome, "changes": [], "connection": connection, "agents": agents()});
            let text = render(&["nemoclaw", command, "deployment.yaml"], result.clone());
            assert_eq!(
                text.contains("Agents, as last applied:"),
                command == "plan",
                "{command}: {text}"
            );
            let lines: Vec<String> = text
                .lines()
                .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
                .collect();
            assert!(
                lines
                    .iter()
                    .any(|line| line == "reviewer: agent critic, no runtime recorded"),
                "{command}: {text}"
            );
            assert_eq!(
                text.matches("fabric-agent-ctl invoke").count(),
                1,
                "{command}: only the agent with a runtime is invocable:\n{text}"
            );
            assert!(
                text.contains("https://github.com/NVIDIA/NemoClaw/blob/")
                    && text.contains("/docs/agents-inference/agents.md")
                    && !text.contains("/blob/v1/"),
                "{command}: {text}"
            );
            let revision = text
                .split("https://github.com/NVIDIA/NemoClaw/blob/")
                .nth(1)
                .unwrap()
                .split('/')
                .next()
                .unwrap();
            assert!(
                revision.len() == 40 && revision.bytes().all(|byte| byte.is_ascii_hexdigit()),
                "the first-request guide must identify an immutable source commit: {text}"
            );
            let machine: Value = serde_json::from_str(&render(
                &["nemoclaw", command, "deployment.yaml", "-o", "json"],
                result,
            ))
            .unwrap();
            assert_eq!(machine["agents"], agents(), "{command}");
        }
    }

    #[test]
    fn results_without_interfaces_show_no_interface_access() {
        let connection = json!({"gatewayEndpoint": "http://127.0.0.1:17671", "workspace": "nc-1234567890abcdef"});
        let result = json!({"outcome": "succeeded", "changes": [], "connection": connection});
        let text = render(&["nemoclaw", "apply", "deployment.yaml"], result);
        assert!(!text.contains("forward service"), "{text}");
    }

    #[test]
    #[cfg(unix)]
    fn a_printed_invoke_runs_with_the_actual_identities_and_selection() {
        use std::{fs, os::unix::fs::PermissionsExt, process::Command};
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("bin");
        fs::create_dir(&bin).unwrap();
        let cli = bin.join("nemoclaw");
        fs::write(&cli, "#!/bin/sh\nprintf '%s\\n' \"$@\" > args.txt\n").unwrap();
        fs::set_permissions(&cli, fs::Permissions::from_mode(0o700)).unwrap();
        let result = json!({"outcome":"succeeded", "changes":[], "agents":agents()});
        let text = render(
            &[
                "nemoclaw",
                "apply",
                "deployment.yaml",
                "--state-dir",
                "state's directory",
                "--bundle",
                "bundle directory",
            ],
            result,
        );
        let command = text
            .lines()
            .find_map(|line| line.trim().strip_prefix("Invoke:"))
            .unwrap()
            .trim();
        let output = Command::new("/bin/sh")
            .args(["-c", command])
            .current_dir(root.path())
            .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );

        let args = fs::read_to_string(root.path().join("args.txt")).unwrap();
        let args: Vec<_> = args.lines().collect();
        for pair in [
            ["--state-dir", "state's directory"],
            ["--bundle", "bundle directory"],
            ["-n", "assistant"],
            ["--agent", "main"],
            ["--runtime-id", "rt-1"],
            ["--input", "FILE"],
        ] {
            assert!(
                args.windows(2).any(|value| value == pair),
                "missing {pair:?}: {args:?}"
            );
        }
    }

    /// An OIDC gateway's plan and apply print one command that registers it
    /// and signs in, with this run's state and bundle, whose arguments the
    /// shell passes through literally.
    #[test]
    #[cfg(unix)]
    fn an_oidc_gateway_prints_one_registration_that_runs_as_printed() {
        use std::{fs, os::unix::fs::PermissionsExt, process::Command};
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("bin");
        fs::create_dir(&bin).unwrap();
        let cli = bin.join("nemoclaw");
        fs::write(&cli, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n").unwrap();
        fs::set_permissions(&cli, fs::Permissions::from_mode(0o700)).unwrap();
        let registration = [
            "gateway",
            "add",
            "https://gateway.example.com",
            "--name=nc-test",
            "--oidc-issuer=https://idp.example.com",
            "--oidc-client-id=client$REVIEW_EXPAND",
            "--oidc-audience=api audience",
            "--oidc-scopes=openid offline'access",
        ];
        let connection = json!({"gatewayEndpoint":"https://gateway.example.com", "workspace":"nc-test",
            "openshellRegistration": registration});
        for (command, outcome) in [("plan", "planned"), ("apply", "succeeded")] {
            let result = json!({"outcome":outcome, "changes":[], "agents":agents(),
                "interfaces":interfaces(), "connection":connection});
            let text = render(
                &[
                    "nemoclaw",
                    command,
                    "deployment.yaml",
                    "--state-dir",
                    "state's directory",
                    "--bundle",
                    "bundle directory",
                ],
                result,
            );
            assert_eq!(text.matches("Register once:").count(), 1, "{text}");
            let run = |label: &str| {
                let printed = text
                    .lines()
                    .find_map(|line| line.trim().strip_prefix(label))
                    .unwrap_or_else(|| panic!("missing {label}\n{text}"))
                    .trim();
                let output = Command::new("/bin/sh")
                    .args(["-c", printed])
                    .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
                    .env("REVIEW_EXPAND", "expanded")
                    .output()
                    .unwrap();
                assert!(output.status.success(), "{printed}");
                String::from_utf8(output.stdout).unwrap()
            };
            let selection = [
                "osh",
                "--state-dir",
                "state's directory",
                "--bundle",
                "bundle directory",
                "--",
            ];
            let expected: Vec<&str> = selection.into_iter().chain(registration).collect();
            assert_eq!(run("Register once:").lines().collect::<Vec<_>>(), expected);
            let expected: Vec<&str> = selection.into_iter().chain(["gateway", "login"]).collect();
            assert_eq!(run("Sign in again:").lines().collect::<Vec<_>>(), expected);
        }
    }

    #[test]
    fn unsupported_bundled_access_has_guidance_instead_of_unusable_commands() {
        let result = json!({"outcome":"succeeded", "changes":[], "agents":agents(), "interfaces":interfaces(),
            "connection":{"workspace":"nc-test", "openshellCliUnavailable":"this gateway requires an unsupported bearer token",
                "openshellRegistration":["gateway","add","https://gateway.example.com"]}});
        let text = render(&["nemoclaw", "apply", "deployment.yaml"], result);
        assert!(text.contains("unsupported bearer token"), "{text}");
        assert!(text.contains("interfaces.md"), "{text}");
        assert!(
            !text.contains("Invoke:")
                && !text.contains("Forward:")
                && !text.contains("Token:")
                && !text.contains("Register once:"),
            "{text}"
        );
    }

    #[test]
    fn connection_output_identifies_the_gateway_and_workspace_without_claiming_access() {
        for (command, outcome) in [("plan", "planned"), ("apply", "succeeded")] {
            let connection = json!({
                "gatewayEndpoint": "https://gateway.example:443",
                "workspace": "nc-1234567890abcdef"
            });
            let result = json!({"outcome": outcome, "changes": [], "connection": connection});
            let text = render(&["nemoclaw", command, "deployment.yaml"], result.clone());
            assert!(
                text.contains("OpenShell gateway: https://gateway.example:443\n"),
                "{text}"
            );
            assert!(
                text.contains("OpenShell workspace: nc-1234567890abcdef\n"),
                "{text}"
            );
            assert!(!text.contains("access verified"));
            let machine: Value = serde_json::from_str(&render(
                &["nemoclaw", command, "deployment.yaml", "-o", "json"],
                result,
            ))
            .unwrap();
            assert_eq!(machine["connection"], connection);
        }
    }

    #[test]
    fn apply_lists_service_urls_after_the_connection_and_names_the_unnamed_endpoint() {
        let urls = json!({
            "assistant": {
                "": "http://ws--assistant.services.example/",
                "dashboard": "http://ws--assistant--dashboard.services.example/\u{1b}[2J"
            },
            "reviewer": {"api": "http://ws--reviewer--api.services.example/"}
        });
        let result = json!({"outcome": "succeeded", "changes": [], "connection": {
            "gatewayEndpoint": "https://gateway.example:443", "workspace": "ws"
        }, "serviceUrls": urls});
        let text = render(&["nemoclaw", "apply", "deployment.yaml"], result.clone());
        assert!(
            text.contains(
                "OpenShell workspace: ws\n\nService URLs:\n  \
                 assistant: http://ws--assistant.services.example/\n  \
                 assistant/dashboard: http://ws--assistant--dashboard.services.example/\\u{1b}[2J\n  \
                 reviewer/api: http://ws--reviewer--api.services.example/\n"
            ),
            "{text}"
        );
        assert!(!text.contains('\u{1b}'));
        let machine: Value = serde_json::from_str(&render(
            &["nemoclaw", "apply", "deployment.yaml", "-o", "json"],
            result,
        ))
        .unwrap();
        assert_eq!(machine["serviceUrls"], urls);
        let none = render(
            &["nemoclaw", "apply", "deployment.yaml"],
            json!({"outcome": "succeeded", "changes": []}),
        );
        assert!(!none.contains("Service URLs"), "{none}");
    }

    #[test]
    fn sandbox_deletion_says_mounted_volumes_survive() {
        // Files on a volume mounted through driverConfig outlive the sandbox,
        // so the deletion warning must not claim every file is gone.
        for (args, outcome) in [
            (&["nemoclaw", "plan", "deployment.yaml"][..], "planned"),
            (&["nemoclaw", "apply", "deployment.yaml"][..], "succeeded"),
            (&["nemoclaw", "destroy"][..], "destroyed"),
        ] {
            let text = render(
                args,
                json!({
                    "outcome": outcome,
                    "changes": [{"resource": "openshell_sandbox.assistant", "actions": ["delete", "create"]}]
                }),
            );
            assert!(text.contains("conversation history"), "{text}");
            assert!(text.contains("mounted volumes"), "{text}");
        }
    }

    #[test]
    fn colored_results_keep_destructive_actions_explicit_and_json_unstyled() {
        let cli = Cli::try_parse_from(["nemoclaw", "destroy"]).unwrap();
        let mut context = RenderContext::new(&cli);
        context.output_palette = Palette { enabled: true };
        let value = json!({
            "outcome": "destroyed",
            "changes": [{"resource": "openshell_sandbox.assistant", "actions": ["delete"]}],
            "retained": ["docker_volume.inference_storage_inference_qwen"]
        });
        let colored = super::render(
            CommandResult::Operation(serde_json::from_value(value.clone()).unwrap()),
            OutputFormat::Text,
            &context,
        )
        .unwrap();
        assert!(colored.contains("\x1b[38;2;118;185;0mDestroy complete"));
        assert!(colored.contains("\x1b[33mdelete\x1b[0m  sandbox/assistant"));
        assert!(colored.contains(
            "\x1b[33mSandbox files and conversation history deleted, except on mounted volumes.\x1b[0m"
        ));
        let machine = super::render(
            CommandResult::Operation(serde_json::from_value(value).unwrap()),
            OutputFormat::Json,
            &context,
        )
        .unwrap();
        assert!(!machine.contains('\x1b'));
        assert_eq!(
            serde_json::from_str::<Value>(&machine).unwrap()["outcome"],
            "destroyed"
        );
    }

    #[test]
    fn resource_results_name_authored_sources_and_separate_deferred_work() {
        let result = json!({"outcome":"planned", "changes":[
            {"resource":"fabric_agent.host", "actions":["update"]},
            {"resource":"terraform_data.agent_host", "actions":["update"]},
            {"resource":"openshell_inference.inference_local-1234", "actions":["update"]},
            {"resource":"openshell_api.tavily_search_0a0b0c0d0e0f_abcdefabcdef", "actions":["create"]},
            {"resource":"vllm_credential_storage.inference_tiny_auth", "actions":["create"]},
            {"resource":"docker_container.ollama_proxy_local", "actions":["create"]},
            {"resource":"ollama_proxy_credential_storage.local", "actions":["create"]}
        ], "resourceSources": {
            "openshell_inference.inference_local-1234":{"name":"responses", "path":"spec.sandboxes[host].inferenceProviders[responses]"}
        }, "deferred":["Gateway is required"], "discovery":{"resources":[
            {"address":"fabric_agent.host", "scope":"deployment", "existed":true, "plannedActions":["update"], "drifted":true, "retained":false, "reusePlanned":false},
            {"address":"openshell_inference.inference_local-1234", "scope":"deployment", "existed":true, "plannedActions":["update"], "drifted":false, "retained":false, "reusePlanned":false},
            {"address":"docker_container.managed_gateway_runtime", "scope":"runtime", "existed":true, "plannedActions":["no-op"], "drifted":true, "retained":false, "reusePlanned":false}
        ]}});
        let text = render(&["nemoclaw", "plan", "spark.yaml"], result.clone());
        for expected in [
            "agent runtime/host",
            "agent configuration/host",
            "provider/responses at spec.sandboxes[host].inferenceProviders[responses]",
            "web search/tavily",
            "inference credentials/tiny",
            "ollama proxy/local",
            "proxy credentials/local",
            "Resources: 3 established (1 unchanged, 2 with planned changes); 0 new.",
            "Refresh differences: 2 resources; may include computed metadata.",
        ] {
            assert!(text.contains(expected), "missing {expected}: {text}");
        }
        assert!(!text.contains("1234"), "{text}");
        assert!(!text.contains("terraform_data"), "{text}");
        assert!(!text.contains("3 unchanged"));
        let verbose = render(
            &["nemoclaw", "plan", "spark.yaml", "--verbose"],
            result.clone(),
        );
        assert!(verbose.contains("openshell_inference.inference_local-1234"));
        let json: Value = serde_json::from_str(&render(
            &["nemoclaw", "plan", "spark.yaml", "-o", "json"],
            result.clone(),
        ))
        .unwrap();
        assert_eq!(json["resourceSources"], result["resourceSources"]);
    }

    #[test]
    fn creation_labels_do_not_imply_sandbox_deletion_or_retention() {
        let result = json!({"outcome":"planned","changes":[
            {"resource":"openshell_workspace.deployment","actions":["create"]},
            {"resource":"openshell_gateway_storage.runtime","actions":["create"]}
        ]});
        let text = render(&["nemoclaw", "plan", "spark.yaml"], result);
        assert!(text.contains("create  OpenShell workspace\n"), "{text}");
        assert!(text.contains("create  gateway storage\n"), "{text}");
        assert!(!text.contains("sandbox files"), "{text}");
        assert!(!text.contains("retained"), "{text}");
    }

    #[test]
    fn plan_discovery_shows_reuse_and_metadata_without_claiming_inference_readiness() {
        let result = json!({"outcome":"planned","changes":[],"discovery":{
            "observations":{"endpoint_0":{"kind":"inference","observation":{"status":"available","reason":null,"source":"control_host_http_models","reachable":true,"authentication":"not_required","models":["advertised-model"],"api_verified":false}}},
            "credentials":[{"reference":"MODEL_KEY","status":"available","reason":null}],
            "resources":[{"address":"docker_volume.example","scope":"runtime","existed":true,"plannedActions":["no-op"],"drifted":false,"retained":true,"reusePlanned":true}]
        }});
        let text = render(&["nemoclaw", "plan", "spark.yaml"], result.clone());
        assert!(
            text.contains("Resources: 1 established (1 unchanged, 0 with planned changes); 0 new."),
            "{text}"
        );
        assert!(
            text.contains("1 advertised model; inference unverified"),
            "{text}"
        );
        assert!(!text.contains("inference ready"));
        let json: Value = serde_json::from_str(&render(
            &["nemoclaw", "plan", "spark.yaml", "-o", "json"],
            result,
        ))
        .unwrap();
        assert_eq!(json["discovery"]["resources"][0]["reusePlanned"], true);
        assert_eq!(
            json["discovery"]["observations"]["endpoint_0"]["observation"]["api_verified"],
            false
        );
    }

    #[test]
    fn unverified_checks_remain_visible_without_making_a_resource_plan_incomplete() {
        let result = json!({"outcome":"planned","changes":[],"unverified":["Service readiness is checked during apply.","Catalog unavailable\u{1b}[2J"]});
        let text = render(&["nemoclaw", "plan", "model.yaml"], result.clone());
        assert!(text.contains("No resource changes planned."), "{text}");
        assert!(text.contains("Unverified checks:"), "{text}");
        assert!(text.contains("Service readiness is checked during apply."));
        assert!(!text.contains("some checks wait for apply"));
        assert!(!text.contains('\u{1b}'));
        let output: Value = serde_json::from_str(&render(
            &["nemoclaw", "plan", "model.yaml", "-o", "json"],
            result.clone(),
        ))
        .unwrap();
        assert_eq!(output["complete"], true);
        assert_eq!(output["unverified"], result["unverified"]);
        let mut blocked = result;
        blocked["deferred"] = json!(["Gateway inventory unavailable"]);
        let text = render(&["nemoclaw", "plan", "model.yaml"], blocked.clone());
        assert!(text.contains("some checks wait for apply"));
        assert!(text.contains("Unverified checks:"));
        let output: Value = serde_json::from_str(&render(
            &["nemoclaw", "plan", "model.yaml", "-o", "json"],
            blocked,
        ))
        .unwrap();
        assert_eq!(output["complete"], false);
    }

    #[test]
    fn follow_up_commands_keep_the_selected_state_and_bundle() {
        for operation in ["plan", "onboard"] {
            let cli = Cli::try_parse_from([
                "nemoclaw",
                "--state-dir",
                "my state",
                "--bundle",
                "my bundle",
                operation,
                "spark.yaml",
            ])
            .unwrap();
            let result = if operation == "onboard" {
                CommandResult::Authored {
                    path: Some("deployment.yaml".into()),
                }
            } else {
                CommandResult::Operation(Box::new(
                    serde_json::from_value(json!({
                        "outcome": "planned",
                        "changes": [],
                        "deferred": ["Gateway inventory unavailable"]
                    }))
                    .unwrap(),
                ))
            };
            let text =
                super::render(result, OutputFormat::Text, &RenderContext::new(&cli)).unwrap();
            let file = if operation == "onboard" {
                "deployment.yaml"
            } else {
                "spark.yaml"
            };
            assert!(
                text.contains(&format!(
                    "nemoclaw apply --state-dir 'my state' --bundle 'my bundle' {file}"
                )),
                "the apply hint must retain the deployment's state and bundle: {text}"
            );
            if operation == "onboard" {
                assert!(
                    text.contains(
                        "nemoclaw plan --state-dir 'my state' --bundle 'my bundle' deployment.yaml"
                    ),
                    "the plan hint must retain the deployment's state and bundle: {text}"
                );
            }
        }
    }

    #[test]
    fn incomplete_plan_never_claims_no_changes() {
        let result =
            json!({"outcome":"planned","changes":[],"deferred":["Gateway inventory unavailable"]});
        let text = render(&["nemoclaw", "plan", "spark.yaml"], result.clone());
        assert!(text.contains("some checks wait for apply"));
        assert!(!text.contains("No resource changes planned"));
        assert!(text.contains("Gateway inventory unavailable"));
        assert!(text.contains("Next: nemoclaw apply spark.yaml"), "{text}");
        let json: Value = serde_json::from_str(&render(
            &["nemoclaw", "plan", "spark.yaml", "-o", "json"],
            result,
        ))
        .unwrap();
        assert_eq!(json["complete"], false);
    }

    #[test]
    fn a_plan_read_from_standard_input_names_apply_from_standard_input() {
        let result =
            json!({"outcome":"planned","changes":[],"deferred":["Gateway inventory unavailable"]});
        let text = render(&["nemoclaw", "plan", "-"], result);
        assert!(text.contains("Next: nemoclaw apply -\n"), "{text}");
    }

    #[test]
    fn actions_and_unknown_addresses_are_never_lost() {
        let result = json!({"outcome":"planned","changes":[
            {"resource":"openshell_sandbox.assistant","actions":["delete","create"]},
            {"resource":"future_provider.unknown","actions":["new-action"]}]});
        let text = render(&["nemoclaw", "plan", "spark.yaml"], result.clone());
        for expected in [
            "2 OpenTofu resources",
            "sandbox/assistant",
            "delete → create",
            "Deletes sandbox files and conversation history",
            "future_provider.unknown",
            "new-action",
        ] {
            assert!(text.contains(expected), "missing {expected}: {text}");
        }
        let verbose = render(&["nemoclaw", "plan", "spark.yaml", "--verbose"], result);
        assert!(verbose.contains("openshell_sandbox.assistant"));
    }

    #[test]
    fn a_planned_replacement_shows_its_reason() {
        let reason = "sandbox exited: SANDBOX_PHASE_ERROR, reason ContainerExited, exit code 1";
        let text = render(
            &["nemoclaw", "plan", "spark.yaml"],
            json!({"outcome":"planned","changes":[
                {"resource":"openshell_sandbox.assistant","actions":["delete","create"],"reason":reason}]}),
        );
        assert!(text.contains(reason), "{text}");
    }

    #[test]
    fn image_bindings_group_by_ordered_actions_and_explain_retention() {
        let result = json!({"outcome":"planned", "changes":[
            {"resource":"docker_image.image_opaque_first", "actions":["delete"]},
            {"resource":"docker_image.image_opaque_second", "actions":["delete"]},
            {"resource":"docker_image.image_opaque_replacement", "actions":["delete", "create"]},
            {"resource":"future_provider.unknown", "actions":["delete"]}
        ]});
        let text = render(&["nemoclaw", "plan", "--destroy"], result.clone());
        assert!(text.contains("4 OpenTofu resources"));
        assert!(text.contains("delete  2 image bindings"));
        assert!(text.contains("delete → create  1 image binding"));
        assert!(text.contains("future_provider.unknown"));
        assert!(!text.contains("opaque_"));
        assert!(text.contains("Downloaded images and local deployment state will be retained."));
        let verbose = render(&["nemoclaw", "plan", "--destroy", "--verbose"], result);
        for name in ["first", "second", "replacement"] {
            assert!(verbose.contains(&format!("docker_image.image_opaque_{name}")));
        }
    }

    #[test]
    fn destroy_separates_sandbox_loss_from_retained_data() {
        let text = render(
            &["nemoclaw", "plan", "--destroy"],
            json!({"outcome":"planned","changes":[{"resource":"openshell_sandbox.assistant","actions":["delete"]}],"retained":["docker_volume.inference_storage_inference_qwen"]}),
        );
        let (remove, keep) = text.split_once("Retained resources:").unwrap();
        assert!(remove.contains("Deletes sandbox files"));
        assert!(keep.contains("model cache/qwen"));
    }

    #[test]
    fn destroy_names_the_objects_and_subnet_expected_from_saved_configuration() {
        let storage = json!({
            "engine":"unix:///var/run/docker.sock",
            "volumes":["nc-0123456789abcdef-gateway-data"],
            "networks":["nc-0123456789abcdef-network"],
            "containers":["nc-0123456789abcdef-gateway-initialize"],
            "subnet":"10.200.7.0/24"
        });
        for (args, outcome) in [
            (&["nemoclaw", "plan", "--destroy"][..], "planned"),
            (&["nemoclaw", "destroy"][..], "destroyed"),
        ] {
            let text = render(
                args,
                json!({"outcome":outcome,"changes":[],
                    "retained":["openshell_gateway_storage.runtime","docker_volume.inference_storage_inference_qwen"],
                    "expectedRetainedObjects":{"openshell_gateway_storage.runtime":storage}}),
            );
            let (_, keep) = text.split_once("Retained resources:").unwrap();
            let (storage, model) = keep.split_once("model cache/qwen").unwrap();
            assert!(storage.contains("gateway storage"), "{text}");
            assert!(storage.contains("Expected objects"), "{text}");
            assert!(storage.contains("configured subnet"), "{text}");
            assert!(!storage.contains("reserving"), "{text}");
            for object in [
                "unix:///var/run/docker.sock",
                "nc-0123456789abcdef-gateway-data",
                "nc-0123456789abcdef-network",
                "nc-0123456789abcdef-gateway-initialize",
                "10.200.7.0/24",
            ] {
                assert!(storage.contains(object), "{object} missing from:\n{text}");
            }
            assert!(!model.contains("nc-0123456789abcdef"), "{text}");
            assert!(
                keep.contains("docs/build-deploy/state.md#finding-retained-docker-objects"),
                "{text}"
            );
        }
        // A cluster's retained storage has no engine objects to name, and no
        // pointer to the Docker inventory.
        let text = render(
            &["nemoclaw", "destroy"],
            json!({"outcome":"destroyed","changes":[],"retained":["openshell_kubernetes_storage.runtime"]}),
        );
        assert!(!text.contains("finding-retained-docker-objects"), "{text}");
    }

    #[test]
    fn a_completed_apply_does_not_claim_responses_and_json_keeps_sdk_facts() {
        let result = json!({"outcome":"succeeded","changes":[]});
        let text = render(&["nemoclaw", "apply", "spark.yaml"], result.clone());
        assert!(text.contains("Apply complete"));
        assert!(text.contains("responses were not tested"));
        let json: Value = serde_json::from_str(&render(
            &["nemoclaw", "apply", "spark.yaml", "-o", "json"],
            result.clone(),
        ))
        .unwrap();
        assert_eq!(json, result);
    }

    #[test]
    fn repeated_destroy_has_a_readable_completion() {
        let text = render(
            &["nemoclaw", "destroy"],
            json!({"outcome":"destroyed","changes":[],"retained":["openshell_workspace.deployment"]}),
        );
        assert!(text.contains("Destroy complete"));
        assert!(text.contains("Nothing to remove."));
    }

    #[test]
    fn failures_share_honest_state_and_interruption_does_not_suggest_apply() {
        let cli = Cli::try_parse_from(["nemoclaw", "destroy"]).unwrap();
        let context = RenderContext::new(&cli);
        context.progress(Arc::new(|_| {}))(nemoclaw_sdk::Progress::MutationStarted);
        let text = render_error(&Error::Cancelled, OutputFormat::Text, &context);
        assert!(text.contains("Destroy interrupted"));
        assert!(text.contains("Changes may already have been made"));
        assert!(!text.contains("reapply"));
        assert_eq!(error_exit_code(&Error::Cancelled), 130);
        let json: Value = serde_json::from_str(&render_error(
            &Error::Cancelled,
            OutputFormat::Json,
            &context,
        ))
        .unwrap();
        assert_eq!(json["outcome"], "interrupted");
        assert_eq!(
            json["remainingState"],
            "Resource state is not confirmed. Changes may already have been made; preserve the deployment state directory."
        );
    }

    #[test]
    fn rejected_health_uses_ordinary_failure_output_and_preserves_state_warning() {
        let cli = Cli::try_parse_from(["nemoclaw", "apply", "spark.yaml"]).unwrap();
        let context = RenderContext::new(&cli);
        context.progress(Arc::new(|_| {}))(nemoclaw_sdk::Progress::MutationStarted);
        let error = Error::Conflict("invalid Fabric health response; resources retained");
        let text = render_error(&error, OutputFormat::Text, &context);
        for expected in [
            "Apply failed",
            "Input: spark.yaml",
            "invalid Fabric health response",
            "preserve the deployment state directory",
        ] {
            assert!(text.contains(expected), "missing {expected}: {text}");
        }
        let json: Value =
            serde_json::from_str(&render_error(&error, OutputFormat::Json, &context)).unwrap();
        assert_eq!(json["outcome"], "failed");
        assert_eq!(json["error"], json!({"message": error.to_string()}));
        assert!(json.get("help").is_none());
        assert_eq!(
            json["remainingState"],
            "Resource state is not confirmed. Changes may already have been made; preserve the deployment state directory."
        );
    }

    #[test]
    fn docker_model_refusal_names_the_service_update_policy_field() {
        for command in ["plan", "apply"] {
            let cli = Cli::try_parse_from(["nemoclaw", command, "spark.yaml"]).unwrap();
            let context = RenderContext::new(&cli);
            let error = Error::DockerModelUpdateRefused {
                service: "qwen".into(),
            };
            let json: Value =
                serde_json::from_str(&render_error(&error, OutputFormat::Json, &context)).unwrap();
            let help = json["help"].as_str().unwrap();
            for expected in [
                "spec.services.qwen.updatePolicy: Recreate",
                "docs/agents-inference/inference.md#setting-container-limits-and-update-policy",
            ] {
                assert!(help.contains(expected), "missing {expected}: {help}");
            }
            let text = render_error(&error, OutputFormat::Text, &context);
            assert!(text.contains(help), "{text}");
        }
    }

    /// Safe native diagnostics must survive either presentation independently
    /// of the progress display. Native failure tests establish their producer.
    #[test]
    fn native_execution_failure_context_and_mutation_facts_survive_both_formats() {
        let error = Error::Execution {
            operation: "apply".into(),
            diagnostic: "sandbox/coder start failed (pi_model_unknown); agent runtime is unavailable; resources retained".into(),
            postcondition_failures: None,
            uncreated: None,
        };
        for mutated in [false, true] {
            let cli =
                Cli::try_parse_from(["nemoclaw", "apply", "pi.yaml", "--progress", "off"]).unwrap();
            let context = RenderContext::new(&cli);
            if mutated {
                context.progress(Arc::new(|_| {}))(nemoclaw_sdk::Progress::MutationStarted);
            }
            assert_eq!(error_exit_code(&error), 1);
            for format in [OutputFormat::Text, OutputFormat::Json] {
                let rendered = render_error(&error, format, &context);
                let (message, remaining) = match format {
                    OutputFormat::Json => {
                        let report: Value = serde_json::from_str(&rendered).unwrap();
                        assert_eq!(report["outcome"], "failed");
                        assert_eq!(report["operation"], "Apply");
                        assert_eq!(report["input"], "pi.yaml");
                        (
                            report["error"]["message"].as_str().unwrap().to_owned(),
                            report["remainingState"].as_str().unwrap().to_owned(),
                        )
                    }
                    OutputFormat::Text => {
                        assert!(rendered.contains("Apply failed"), "{rendered}");
                        assert!(rendered.contains("Input: pi.yaml"), "{rendered}");
                        (rendered.clone(), rendered)
                    }
                };
                for expected in [
                    "sandbox/coder",
                    "start",
                    "pi_model_unknown",
                    "agent runtime is unavailable",
                    "resources retained",
                ] {
                    assert!(message.contains(expected), "missing {expected}: {message}");
                }
                if mutated {
                    assert!(
                        remaining.contains("Changes may already have been made"),
                        "{remaining}"
                    );
                    assert!(
                        !remaining.contains("No runtime resources changed"),
                        "{remaining}"
                    );
                } else {
                    assert!(
                        remaining.contains("No runtime resources changed"),
                        "{remaining}"
                    );
                    assert!(
                        !remaining.contains("Changes may already have been made"),
                        "{remaining}"
                    );
                }
            }
        }
    }

    #[test]
    fn later_preflight_failure_does_not_erase_prior_mutations() {
        let cli =
            Cli::try_parse_from(["nemoclaw", "apply", "spark.yaml", "--progress", "off"]).unwrap();
        let context = RenderContext::new(&cli);
        let error = nemoclaw_sdk::config::ConfigError::new("later-stage validation failed");
        let observe = context.progress(Arc::new(|_| {}));
        observe(nemoclaw_sdk::Progress::MutationStarted);
        observe(nemoclaw_sdk::Progress::Planning);
        for format in [OutputFormat::Text, OutputFormat::Json] {
            let report = render_error(&error, format, &context);
            assert!(report.contains("Changes may already have been made"));
            assert!(!report.contains("No runtime resources changed"));
        }
    }

    #[test]
    fn configuration_failure_does_not_imply_partial_apply() {
        let cli = Cli::try_parse_from(["nemoclaw", "apply", "spark.yaml"]).unwrap();
        let error = nemoclaw_sdk::config::ConfigError::new("missing apiVersion");
        let text = render_error(&error, OutputFormat::Text, &RenderContext::new(&cli));
        assert!(text.contains("No runtime resources changed."));
        assert!(!text.contains("Changes may already have been made"));
    }

    #[test]
    fn complete_plan_is_explicit_in_json_and_empty_plan_is_not_health() {
        let result = json!({"outcome":"planned", "changes":[]});
        let text = render(&["nemoclaw", "plan", "spark.yaml"], result.clone());
        assert!(text.contains("No resource changes planned."));
        assert!(!text.contains("healthy"));
        let value: Value = serde_json::from_str(&render(
            &["nemoclaw", "plan", "spark.yaml", "-o", "json"],
            result,
        ))
        .unwrap();
        assert_eq!(value["complete"], true);
    }

    #[test]
    fn output_failure_does_not_relabel_successful_operation() {
        let cli = Cli::try_parse_from(["nemoclaw", "apply", "spark.yaml"]).unwrap();
        let error = std::io::Error::new(std::io::ErrorKind::BrokenPipe, "closed output stream");
        let text = render_output_error(&error, &RenderContext::new(&cli));
        assert!(text.contains("Apply completed, but its result could not be reported"));
        assert!(!text.contains("Apply failed"));
        assert!(!text.contains("Resource state is not confirmed"));
    }

    #[test]
    fn multiline_diagnostics_keep_lines_without_terminal_control_sequences() {
        let cli = Cli::try_parse_from(["nemoclaw", "apply", "spark.yaml"]).unwrap();
        let error = Error::Execution {
            operation: "apply".into(),
            diagnostic: "first line\nnext line\u{1b}[2J".into(),
            postcondition_failures: None,
            uncreated: None,
        };
        let text = render_error(&error, OutputFormat::Text, &RenderContext::new(&cli));
        assert!(text.contains("first line\nnext line"));
        assert!(!text.contains('\u{1b}'));
    }

    #[test]
    fn terminal_controls_cannot_overwrite_output() {
        let result = json!({"outcome":"planned","changes":[{"resource":"evil\u{1b}[2J\nresource","actions":["create\rspoof"]}]});
        let text = render(&["nemoclaw", "plan", "spark.yaml"], result);
        assert!(!text.contains('\u{1b}'));
        assert!(!text.contains('\r'));
        assert!(text.contains("\\nresource"));
        assert!(!terminal_text("x\u{202e}y").contains('\u{202e}'));
        assert_eq!(duration(Duration::from_secs(667)), "11m 7s");
    }
}

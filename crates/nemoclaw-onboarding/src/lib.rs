// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Shared terminal onboarding frontend for the native CLI and standalone example.
mod express;
#[cfg(test)]
#[path = "../../test-support/http.rs"]
mod http;
mod local_nim;
mod release_images;
mod tui;
pub use express::ExpressMode;
use nemoclaw_authoring::{Capabilities, new_deployment_uid};
use nemoclaw_authoring::{JourneyDefinition, JourneyScope, JourneyState, PartialDocument};
use nemoclaw_sdk::{CancellationToken, Error, config::MAX_DOCUMENT_BYTES};
use std::{
    io::{IsTerminal, Read, Write},
    path::Path,
};
pub use tui::{SelectOption, SelectOutcome, select_inline};

/// Read-only defaults for a new deployment with a fresh identity.
pub enum Source<'a> {
    Defaults,
    Template(&'a Path),
}

/// Run the questionnaire and save to a new file. Cancellation writes nothing.
/// With `discover`, the target's engines, image, gateway, model catalog, and
/// credential references are read; without it, they remain explicitly
/// unverified. Reads never create deployment state or apply resources.
/// A release `version` adds its release's agent images as suggestions.
/// With discovery and the built-in defaults, `express` decides whether a DGX
/// Spark or DGX Station is offered Express; a template turns it off.
/// A `notice` is shown on the welcome screen, before the first question.
pub async fn author(
    source: Source<'_>,
    output: &Path,
    discover: bool,
    express: ExpressMode,
    cancel: &CancellationToken,
    version: Option<&str>,
    notice: Option<String>,
) -> Result<bool, Box<dyn std::error::Error>> {
    if cancel.is_cancelled() {
        return Err(Error::Cancelled.into());
    }
    if output.try_exists()? {
        return Err("output already exists; choose a new path with --output".into());
    }
    if express == ExpressMode::Require && (!discover || !matches!(source, Source::Defaults)) {
        return Err("Express needs discovery and the built-in defaults, not a template".into());
    }
    if !std::io::stdin().is_terminal() || !std::io::stderr().is_terminal() {
        return Err("onboarding requires a terminal on stdin and stderr".into());
    }
    let (capabilities, warning) = release_images::load(
        Capabilities::available(),
        version,
        release_images::RELEASES,
        cancel,
    )
    .await?;
    let express = match source {
        Source::Defaults if discover => express,
        _ => ExpressMode::Off,
    };
    let state = load_journey_on(source, &capabilities, host_port_taken)?;
    let Some(saved) = tui::run(
        capabilities,
        state,
        cancel,
        discover,
        express,
        output,
        tui::Notes {
            release_warning: warning,
            welcome_notice: notice,
        },
    )
    .await?
    else {
        // The terminal is restored: say why nothing was written.
        report_cancelled(&mut std::io::stderr());
        return Ok(false);
    };
    if cancel.is_cancelled() {
        return Err(Error::Cancelled.into());
    }
    write_path(output, saved.yaml.as_bytes())?;
    // The terminal is restored: leave what was saved in the scrollback.
    let _ = saved
        .receipt
        .write(&mut std::io::stderr(), tui::color_enabled());
    Ok(true)
}

/// Tell the user that leaving onboarding wrote nothing.
fn report_cancelled(out: &mut impl Write) {
    let _ = writeln!(out, "Onboarding cancelled; nothing was saved.");
}

/// [`load_journey_on`] on a machine where no port is taken, so a test's
/// journey doesn't depend on the ports its host has in use.
#[cfg(test)]
fn load_journey(
    source: Source<'_>,
    capabilities: &Capabilities,
) -> Result<JourneyState, Box<dyn std::error::Error>> {
    load_journey_on(source, capabilities, |_| false)
}

/// The onboarding journey for `source` on a machine where `port_taken` says
/// which local ports are in use.
fn load_journey_on(
    source: Source<'_>,
    capabilities: &Capabilities,
    port_taken: impl Fn(u16) -> bool,
) -> Result<JourneyState, Box<dyn std::error::Error>> {
    let source_kind = match source {
        Source::Defaults => SourceKind::Defaults,
        Source::Template(_) => SourceKind::Template,
    };
    let bytes = match source {
        Source::Defaults => include_bytes!("defaults.yaml").to_vec(),
        Source::Template(path) => read_template(path)?,
    };
    let partial = PartialDocument::from_yaml(&bytes)?;
    let mut supplied = partial.supplied().clone();
    let metadata = supplied
        .as_object_mut()
        .ok_or("template root must be an object")?
        .entry("metadata")
        .or_insert_with(|| serde_json::json!({}));
    metadata
        .as_object_mut()
        .ok_or("template metadata must be an object")?
        .insert("uid".into(), serde_json::json!(new_deployment_uid()?));
    let partial = PartialDocument::from_yaml(&serde_json::to_vec(&supplied)?)?;
    let definition = JourneyDefinition::new("onboarding", partial);
    // The harness question holds the template's sandbox name. A template
    // without exactly one sandbox has none, and the journey refuses to start.
    let harness = definition.harness_question();
    // Isolated is the only network tier, and omitting it selects isolated.
    let tier = harness
        .as_deref()
        .and_then(|harness| harness.strip_suffix("/harness/kind"))
        .map(|sandbox| format!("{sandbox}/network/tier"));
    let sandbox = harness
        .as_deref()
        .and_then(|harness| harness.strip_suffix("/harness/kind"));
    let overrides = sandbox.map(|sandbox| format!("{sandbox}/agent/inference/routes/0/overrides"));
    let openclaw_values = sandbox.map(|sandbox| {
        [(
            format!("{sandbox}/harness/settings/interfaces"),
            serde_json::json!({"dashboard": {"port": 18789}}),
        )]
    });
    let hermes_values = sandbox.map(|sandbox| {
        [(
            format!("{sandbox}/harness/settings/interfaces"),
            serde_json::json!({
                "dashboard": {"port": 9119},
                "terminal": {"port": 9119},
            }),
        )]
    });
    let pi_values = sandbox
        .zip(overrides.as_deref())
        .map(|(sandbox, overrides)| {
            [
                (
                    format!("{sandbox}/harness/settings"),
                    serde_json::json!({"sdk": {"enabled": false}, "interfaces": {"terminal": {}}}),
                ),
                (
                    format!("{overrides}/extensions/input"),
                    serde_json::json!(["text"]),
                ),
                (
                    format!("{overrides}/extensions/cost"),
                    serde_json::json!({"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0}),
                ),
            ]
        });
    let model = overrides
        .as_deref()
        .map(|overrides| format!("{overrides}/model"));
    let image = sandbox.map(|sandbox| format!("{sandbox}/image/ref"));
    let model_limits = overrides.as_deref().map(|overrides| {
        [
            format!("{overrides}/maxTokens"),
            format!("{overrides}/extensions/context_window"),
        ]
    });
    let mut state = definition
        // The agent comes first, so a name the template leaves out can be
        // suggested from it.
        .ask(harness)
        .ask(["/metadata/name"])
        // Only these run as full agents in a deployment today; a template that
        // names another harness keeps it.
        .offer_harnesses([
            "nvidia.fabric.openclaw",
            "nvidia.fabric.hermes",
            "nvidia.fabric.pi",
        ])
        // Offer local container engines by default; a template that names a
        // cluster target still keeps it.
        .offer_targets(["docker", "podman"])
        // Enable default interactive interfaces for OpenClaw (Control UI) and
        // Hermes (browser dashboard + terminal UI) so new deployments can be
        // used right away after onboarding.
        .harness_values(
            "nvidia.fabric.openclaw",
            openclaw_values.into_iter().flatten(),
        )
        .harness_values("nvidia.fabric.hermes", hermes_values.into_iter().flatten())
        // A person works with Pi through its terminal UI, which runs only
        // without Pi's embedded SDK session. For a model Pi doesn't ship, Pi
        // also needs its input kinds and cost rates; zero rates turn off
        // Pi's cost tracking.
        .harness_values("nvidia.fabric.pi", pi_values.into_iter().flatten())
        // Pi needs a model's token limits unless Pi ships the model, and the
        // SDK can't tell which models those are.
        .ask_for_harness("nvidia.fabric.pi", model_limits.into_iter().flatten())
        .ask(["/spec/gateway/target", "inference:preset"])
        .ask([JourneyScope::InferenceApi])
        .ask(model)
        .ask([JourneyScope::RouteModels])
        // Adapter settings keep their defaults, including messaging channels
        // until onboarding has a channel journey. Optional native settings
        // keep theirs too; Fabric-required and invalid ones are still asked.
        .omit([JourneyScope::ActiveAdapterSettings])
        .ask(image)
        .ask(["network:tier", "network:presets"])
        .ask([JourneyScope::DeploymentFields])
        .omit([
            "/spec/gateway/target/docker/port",
            "/spec/gateway/target/docker/networkCIDR",
            "/spec/gateway/target/podman/port",
            "/spec/gateway/target/podman/networkCIDR",
        ])
        .omit(tier)
        .start(capabilities)?;
    // A template names its own gateway; the defaults take the next free port
    // when another deployment already holds the default.
    if matches!(source_kind, SourceKind::Defaults)
        && let Some(port) = free_gateway_port(port_taken)
    {
        state.use_gateway_port(port)?;
    }
    Ok(state)
}

enum SourceKind {
    Defaults,
    Template,
}

/// The port a new deployment's managed gateway takes on this machine: `None`
/// when the default is free, otherwise the first free one above it, as a
/// second deployment's gateway needs. Plan refuses a taken port, and once a
/// plan succeeds the port can't change.
fn free_gateway_port(port_taken: impl Fn(u16) -> bool) -> Option<u16> {
    let default = nemoclaw_sdk::config::GATEWAY_PORT;
    if !port_taken(default) {
        return None;
    }
    (default + 1..default + 100).find(|port| !port_taken(*port))
}

/// Whether something on this machine already listens on loopback `port`.
/// Docker publishes a gateway's port on this machine, so another
/// deployment's gateway counts.
fn host_port_taken(port: u16) -> bool {
    matches!(
        std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)),
        Err(error) if error.kind() == std::io::ErrorKind::AddrInUse
    )
}

/// The Express journey for `template`, a sparse deployment bound to this
/// machine, with a new deployment UID. It asks only for what the template
/// leaves out, which is its images, and keeps adapter settings at their
/// defaults.
pub(crate) fn express_journey(
    template: &serde_json::Value,
    capabilities: &Capabilities,
) -> Result<JourneyState, Box<dyn std::error::Error>> {
    let mut supplied = template.clone();
    supplied["metadata"]["uid"] = serde_json::json!(new_deployment_uid()?);
    let partial = PartialDocument::from_yaml(&serde_json::to_vec(&supplied)?)?;
    let mut state = JourneyDefinition::new("express", partial)
        .omit([JourneyScope::ActiveAdapterSettings])
        .ask(["network:tier", "network:presets"])
        .start(capabilities)?;
    // Like NemoClaw v0's non-interactive onboarding, Express takes the
    // suggested tier, Balanced unless the template supplies its own grants,
    // and its presets without asking.
    for id in ["network:tier", "network:presets"] {
        let suggestion = state
            .resolve(capabilities)?
            .question(id)
            .and_then(|question| question.suggestion().cloned());
        if let Some(suggestion) = suggestion {
            state.answer(capabilities, id, Some(suggestion))?;
        }
    }
    state.resolve(capabilities)?;
    Ok(state)
}

fn read_template(path: &Path) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let mut bytes = Vec::new();
    std::fs::File::open(path)?
        .take(MAX_DOCUMENT_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_DOCUMENT_BYTES {
        return Err("configuration exceeds 1 MiB".into());
    }
    Ok(bytes)
}

fn write_path(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    temporary.write_all(bytes)?;
    temporary.as_file().sync_all()?;
    temporary
        .persist_noclobber(path)
        .map_err(|error| error.error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_taken_default_gateway_port_moves_to_the_next_free_one() {
        let default = nemoclaw_sdk::config::GATEWAY_PORT;
        assert_eq!(free_gateway_port(|_| false), None);
        assert_eq!(
            free_gateway_port(|port| port <= default + 1),
            Some(default + 2)
        );
    }

    #[test]
    fn the_moved_gateway_port_reaches_the_saved_deployment_on_either_engine() {
        let default = nemoclaw_sdk::config::GATEWAY_PORT;
        for (runtime, pointer) in [
            ("docker", "/spec/gateway/target/docker/port"),
            ("podman", "/spec/gateway/target/podman/port"),
        ] {
            let capabilities = Capabilities::available();
            let mut state =
                load_journey_on(Source::Defaults, &capabilities, |port| port == default).unwrap();
            let target = state
                .resolve(&capabilities)
                .unwrap()
                .question("/spec/gateway/target")
                .map(|question| question.choices().to_vec())
                .unwrap_or_default();
            let choice = target
                .iter()
                .find(|choice| choice.to_string().contains(runtime))
                .cloned()
                .unwrap_or_else(|| panic!("{runtime} in {target:?}"));
            state
                .answer(&capabilities, "/spec/gateway/target", Some(choice))
                .unwrap();
            assert_eq!(
                state.values().pointer(pointer),
                Some(&json!(default + 1)),
                "{runtime}: {}",
                state.values()["spec"]["gateway"]
            );
        }
    }

    #[test]
    fn a_template_keeps_its_gateway_as_written() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("template.yaml");
        std::fs::write(&path, include_bytes!("defaults.yaml")).unwrap();
        let capabilities = Capabilities::available();
        let state = load_journey_on(Source::Template(&path), &capabilities, |_| true).unwrap();
        assert_eq!(
            state.values().pointer("/spec/gateway/target/docker/port"),
            None
        );
    }

    #[test]
    fn leaving_onboarding_says_that_nothing_was_saved() {
        let mut out = Vec::new();
        report_cancelled(&mut out);
        assert_eq!(
            String::from_utf8(out).unwrap(),
            "Onboarding cancelled; nothing was saved.\n"
        );
    }

    #[test]
    fn onboarding_offers_network_presets() {
        let capabilities = Capabilities::available();
        let journey = load_journey(Source::Defaults, &capabilities).unwrap();
        assert!(
            journey
                .resolve(&capabilities)
                .unwrap()
                .question("network:presets")
                .is_some(),
            "onboarding must offer network presets"
        );
    }

    #[test]
    fn express_applies_the_balanced_tier_without_asking() {
        let capabilities = Capabilities::available();
        for example in [
            include_str!(
                "../../../examples/platforms/docker/vllm/dgx-spark/openclaw-dgx-spark.yaml"
            ),
            include_str!(
                "../../../examples/platforms/docker/vllm/dgx-station/openclaw-dgx-station.yaml"
            ),
        ] {
            let template: serde_json::Value = serde_saphyr::from_str(example).unwrap();
            let state = express_journey(&template, &capabilities).unwrap();
            let resolution = state.resolve(&capabilities).unwrap();
            assert!(resolution.question("network:tier").is_none());
            assert!(resolution.question("network:presets").is_none());
            let grants = &state.values()["spec"]["sandboxes"]["assistant"]["network"]["grants"];
            for preset in ["npm", "pypi", "huggingface", "brave"] {
                assert!(grants.get(preset).is_some(), "{preset}: {grants}");
            }
            assert_eq!(state.network_tier(), Some("balanced"));
        }
    }

    #[test]
    fn onboarding_asks_the_network_tier_before_the_presets() {
        let capabilities = Capabilities::available();
        let journey = load_journey(Source::Defaults, &capabilities).unwrap();
        let resolution = journey.resolve(&capabilities).unwrap();
        let ids: Vec<_> = resolution.questions().iter().map(|q| q.id()).collect();
        let tier = ids.iter().position(|id| *id == "network:tier");
        let presets = ids.iter().position(|id| *id == "network:presets");
        assert!(tier.is_some() && tier < presets, "{ids:?}");
    }

    #[test]
    fn default_source_starts_a_sparse_journey_with_existing_questions() {
        let capabilities = Capabilities::available();
        let journey = load_journey(Source::Defaults, &capabilities).unwrap();
        let resolution = journey.resolve(&capabilities).unwrap();
        assert!(resolution.question("/metadata/name").is_some());
        assert!(resolution.question("inference:preset").is_some());
        assert!(resolution.question("/spec/gateway/target").is_some());
    }

    #[test]
    fn tui_accepts_a_resolved_question_through_journey_state() {
        let capabilities = Capabilities::available();
        let state = load_journey(Source::Defaults, &capabilities).unwrap();
        let mut wizard = tui::JourneyWizard::new(capabilities, state);
        assert_eq!(
            wizard.question().unwrap().unwrap().id(),
            "/spec/sandboxes/assistant/harness/kind"
        );
        wizard
            .submit(Some(serde_json::json!("nvidia.fabric.openclaw")))
            .unwrap();
        assert_eq!(wizard.question().unwrap().unwrap().id(), "/metadata/name");
        wizard
            .submit(Some(serde_json::json!("guided-deployment")))
            .unwrap();
        assert_eq!(
            wizard.state().values().pointer("/metadata/name"),
            Some(&serde_json::json!("guided-deployment"))
        );
    }

    /// Choosing Pi sets it up for its terminal UI, which needs Pi's embedded
    /// SDK session off, and for a model Pi doesn't ship.
    #[test]
    fn choosing_pi_sets_it_up_for_its_terminal_ui() {
        let capabilities = Capabilities::available();
        let mut state = load_journey(Source::Defaults, &capabilities).unwrap();
        let harness = "/spec/sandboxes/assistant/harness/kind";
        state
            .answer(
                &capabilities,
                harness,
                Some(serde_json::json!("nvidia.fabric.pi")),
            )
            .unwrap();
        assert_eq!(
            state
                .values()
                .pointer("/spec/sandboxes/assistant/harness/settings"),
            Some(&serde_json::json!({"sdk": {"enabled": false}, "interfaces": {"terminal": {}}}))
        );
        // Pi needs these for a model it doesn't ship; zero rates turn off its
        // cost tracking.
        assert_eq!(
            state
                .values()
                .pointer("/spec/sandboxes/assistant/agent/inference/routes/0/overrides/extensions"),
            Some(&serde_json::json!({
                "input": ["text"],
                "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0}
            }))
        );
    }

    /// Pi needs a model's token limits unless Pi ships the model, so choosing
    /// Pi asks them.
    #[test]
    fn choosing_pi_asks_the_models_token_limits() {
        let capabilities = Capabilities::available();
        let mut state = load_journey(Source::Defaults, &capabilities).unwrap();
        let overrides = "/spec/sandboxes/assistant/agent/inference/routes/0/overrides";
        let limits = [
            format!("{overrides}/maxTokens"),
            format!("{overrides}/extensions/context_window"),
        ];
        let asked = |state: &nemoclaw_authoring::JourneyState| {
            let resolution = state.resolve(&capabilities).unwrap();
            limits
                .iter()
                .filter(|id| resolution.question(id).is_some())
                .count()
        };
        assert_eq!(asked(&state), 0);
        state
            .answer(
                &capabilities,
                "/spec/sandboxes/assistant/harness/kind",
                Some(serde_json::json!("nvidia.fabric.pi")),
            )
            .unwrap();
        assert_eq!(asked(&state), 2);
        for (id, value) in limits.iter().zip([4096, 131072]) {
            state
                .answer(&capabilities, id, Some(serde_json::json!(value)))
                .unwrap();
        }
        assert_eq!(asked(&state), 0);
        assert_eq!(
            state
                .values()
                .pointer(&format!("{overrides}/extensions/context_window")),
            Some(&serde_json::json!(131072))
        );
    }

    #[test]
    fn template_runs_replace_only_the_identity_and_preserve_the_source() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("template.yaml");
        let original = include_bytes!("../../../examples/onboarding/openclaw.yaml");
        std::fs::write(&path, original).unwrap();
        let capabilities = Capabilities::available();
        let first = load_journey(Source::Template(&path), &capabilities).unwrap();
        let second = load_journey(Source::Template(&path), &capabilities).unwrap();
        let mut first_values = first.values().clone();
        let first_uid = first_values.pointer("/metadata/uid").cloned().unwrap();
        let second_uid = second.values().pointer("/metadata/uid").cloned().unwrap();
        assert_ne!(first_uid, second_uid);
        first_values["metadata"]["uid"] = second_uid;
        assert_eq!(&first_values, second.values());
        assert_eq!(std::fs::read(&path).unwrap(), original);
    }

    #[test]
    fn sparse_template_input_enforces_size_and_single_sandbox_bounds() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("template.yaml");
        std::fs::write(&path, vec![b' '; (MAX_DOCUMENT_BYTES + 1) as usize]).unwrap();
        assert_eq!(
            read_template(&path).unwrap_err().to_string(),
            "configuration exceeds 1 MiB"
        );

        let mut values: serde_json::Value =
            serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
                .unwrap();
        let second = values["spec"]["sandboxes"]["assistant"].clone();
        values["spec"]["sandboxes"]["second"] = second;
        let yaml = serde_json::to_vec(&values).unwrap();
        std::fs::write(&path, &yaml).unwrap();
        assert!(load_journey(Source::Template(&path), &Capabilities::available()).is_err());
        assert_eq!(std::fs::read(path).unwrap(), yaml);
    }

    #[test]
    fn unknown_adapter_template_keeps_authored_settings_and_reports_unverified_schema() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("unknown.yaml");
        let mut values: serde_json::Value =
            serde_saphyr::from_slice(include_bytes!("../../../examples/onboarding/openclaw.yaml"))
                .unwrap();
        values["spec"]["sandboxes"]["assistant"]["harness"] = serde_json::json!({
            "kind": "fixture-reopen-adapter",
            "settings": {"custom_option": "retained"}
        });
        std::fs::write(&path, serde_json::to_vec(&values).unwrap()).unwrap();
        let capabilities = Capabilities::available();
        let journey = load_journey(Source::Template(&path), &capabilities).unwrap();
        assert_eq!(
            journey
                .values()
                .pointer("/spec/sandboxes/assistant/harness/settings/custom_option"),
            Some(&serde_json::json!("retained"))
        );
        let resolution = journey.resolve(&capabilities).unwrap();
        assert!(
            resolution
                .unverified()
                .iter()
                .any(|reason| reason.contains("adapter schema"))
        );
        assert!(resolution.materialized_document().is_none());
    }

    #[test]
    fn saving_never_overwrites_the_template_or_an_existing_output() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("template.yaml");
        std::fs::write(&path, "original").unwrap();
        assert_eq!(
            write_path(&path, b"replacement").unwrap_err().kind(),
            std::io::ErrorKind::AlreadyExists
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "original");
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn bundled_template_is_supported_by_the_questionnaire() {
        let capabilities = Capabilities::available();
        let template =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/onboarding/openclaw.yaml");
        let state = load_journey(Source::Template(&template), &capabilities).unwrap();
        let written: serde_json::Value =
            serde_saphyr::from_str(&std::fs::read_to_string(&template).unwrap()).unwrap();
        let model = "/spec/sandboxes/assistant/agent/inference/routes/0/overrides/model";
        assert!(
            written.pointer(model).is_some(),
            "the template names no model"
        );
        assert_eq!(state.values().pointer(model), written.pointer(model));
    }

    #[tokio::test]
    async fn express_require_rejects_conflicting_flags_before_terminal_or_network() {
        let directory = tempfile::tempdir().unwrap();
        let output = directory.path().join("out.yaml");
        let cancel = CancellationToken::new();

        let err = author(
            Source::Defaults,
            &output,
            false,
            ExpressMode::Require,
            &cancel,
            Some("v0.1.0"),
            None,
        )
        .await
        .unwrap_err()
        .to_string();
        assert_eq!(
            err,
            "Express needs discovery and the built-in defaults, not a template"
        );

        let template =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/onboarding/openclaw.yaml");
        let err = author(
            Source::Template(&template),
            &output,
            true,
            ExpressMode::Require,
            &cancel,
            Some("v0.1.0"),
            None,
        )
        .await
        .unwrap_err()
        .to_string();
        assert_eq!(
            err,
            "Express needs discovery and the built-in defaults, not a template"
        );
    }
}

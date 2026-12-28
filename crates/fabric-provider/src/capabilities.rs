// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! What an image says about its Fabric catalog, and whether it suits a sandbox.

use async_trait::async_trait;
use nemoclaw_backend::{EnvironmentSecrets, ObservationStatus};
use nemoclaw_docker::Engines;
use nemoclaw_fabric::{FabricRequirements, capabilities::Support, judge_image, observe_fabric};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Arc;
use tf_provider::{
    DataSource, Diagnostics,
    schema::{Attribute, AttributeConstraint, AttributeType, Block, Schema},
    value::{Value, ValueEmpty},
};

/// Data source for an image's Fabric catalog and its compatibility with a
/// sandbox. It reads through the engine named on each read.
pub struct FabricCapabilitiesDataSource(pub Arc<dyn Engines>);

impl Default for FabricCapabilitiesDataSource {
    fn default() -> Self {
        Self(Arc::new(nemoclaw_docker::Direct))
    }
}

/// Inputs and outputs of `fabric_harnesses`. OpenTofu requires every
/// declared attribute, including absent optional values.
#[derive(Default, Serialize, Deserialize)]
pub struct FabricCapabilitiesState {
    engine: Value<String>,
    image: Value<String>,
    metadata_env: Value<String>,
    config_json: Value<String>,
    /// Where the user wrote each field of `config_json`, as a JSON object from
    /// Fabric path to authored path. Rejections name the authored field.
    config_provenance_json: Value<String>,
    filesystem_read: Value<Vec<Value<String>>>,
    architecture: Value<String>,
    operating_system: Value<String>,
    /// The pulled image's engine ID: unknown until the pull, which defers the
    /// read to apply.
    image_id: Value<String>,
    compatibility_status: Value<String>,
    runtime_json: Value<String>,
    /// The generic sandbox launch for the configured agent.
    launch_json: Value<String>,
    binaries_json: Value<String>,
    observation_json: Value<String>,
    available: Value<bool>,
    status: Value<String>,
}

fn known(value: &Value<String>) -> Option<&str> {
    match value {
        Value::Value(value) => Some(value.as_str()),
        _ => None,
    }
}

impl FabricCapabilitiesState {
    /// Mark every output unknown, for inputs not yet known at plan time.
    fn defer(mut self) -> Self {
        self.observation_json = Value::Unknown;
        self.available = Value::Unknown;
        self.status = Value::Unknown;
        self.compatibility_status = Value::Unknown;
        self.runtime_json = Value::Unknown;
        self.launch_json = Value::Unknown;
        self.binaries_json = Value::Unknown;
        self
    }
}

/// The Fabric requirements the inputs describe: none when no configuration
/// is given, and an error when the configuration names no adapter.
fn requirements(config: &FabricCapabilitiesState) -> Result<Option<FabricRequirements>, ()> {
    let Value::Value(json) = &config.config_json else {
        return Ok(None);
    };
    let configuration: serde_json::Value = serde_json::from_str(json).map_err(|_| ())?;
    if !configuration
        .pointer("/harness/adapter_id")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|id| !id.is_empty())
    {
        return Err(());
    }
    let filesystem_read = match &config.filesystem_read {
        Value::Value(paths) => Some(
            paths
                .iter()
                .map(|path| match path {
                    Value::Value(path) => Ok(path.clone()),
                    _ => Err(()),
                })
                .collect::<Result<_, _>>()?,
        ),
        _ => None,
    };
    let provenance = match &config.config_provenance_json {
        Value::Value(json) => serde_json::from_str(json).map_err(|_| ())?,
        _ => Default::default(),
    };
    Ok(Some(FabricRequirements {
        configuration,
        filesystem_read,
        provenance,
    }))
}

fn valid(config: &FabricCapabilitiesState) -> bool {
    // An empty engine selects verified image metadata instead of an engine read.
    let engine_valid = match &config.engine {
        Value::Unknown => true,
        Value::Value(engine) => {
            engine.is_empty() || nemoclaw_docker::validate_engine_endpoint(engine).is_ok()
        }
        Value::Null => false,
    };
    let image_valid = matches!(&config.image, Value::Unknown)
        || matches!(&config.image, Value::Value(image) if !image.is_empty());
    // Unknown values are checked again when the read runs.
    let requirements_valid = matches!(&config.config_json, Value::Unknown)
        || matches!(&config.config_provenance_json, Value::Unknown)
        || matches!(&config.filesystem_read, Value::Value(paths) if paths.iter().any(|p| matches!(p, Value::Unknown)))
        || requirements(config).is_ok();
    let metadata_valid = match &config.metadata_env {
        Value::Null | Value::Unknown => true,
        Value::Value(name) => {
            (matches!(&config.engine, Value::Unknown)
                || matches!(&config.engine, Value::Value(engine) if engine.is_empty()))
                && regex::Regex::new(r"^[A-Z_][A-Z0-9_]*$")
                    .expect("constant environment name pattern")
                    .is_match(name)
        }
    };
    engine_valid && image_valid && requirements_valid && metadata_valid
}

#[async_trait]
impl DataSource for FabricCapabilitiesDataSource {
    type State<'a> = FabricCapabilitiesState;
    type ProviderMetaState<'a> = ValueEmpty;

    fn schema(&self, _: &mut Diagnostics) -> Option<Schema> {
        use AttributeConstraint::{Computed, Optional, Required};
        use AttributeType::{Bool, String};
        Some(Schema {
            version: 0,
            block: Block {
                attributes: [
                    ("engine", String, Required),
                    ("image", String, Required),
                    ("metadata_env", String, Optional),
                    ("config_json", String, Optional),
                    ("config_provenance_json", String, Optional),
                    (
                        "filesystem_read",
                        AttributeType::List(Box::new(String)),
                        Optional,
                    ),
                    ("architecture", String, Optional),
                    ("operating_system", String, Optional),
                    ("image_id", String, Optional),
                    ("observation_json", String, Computed),
                    ("available", Bool, Computed),
                    ("status", String, Computed),
                    ("compatibility_status", String, Computed),
                    ("runtime_json", String, Computed),
                    ("launch_json", String, Computed),
                    ("binaries_json", String, Computed),
                ]
                .into_iter()
                .map(|(name, attr_type, constraint)| {
                    (
                        name.into(),
                        Attribute {
                            attr_type,
                            constraint,
                            ..Default::default()
                        },
                    )
                })
                .collect(),
                ..Default::default()
            },
        })
    }

    async fn validate<'a>(
        &self,
        diags: &mut Diagnostics,
        config: FabricCapabilitiesState,
    ) -> Option<()> {
        if valid(&config) {
            Some(())
        } else {
            diags.root_error_short("Invalid discovery target or selection");
            None
        }
    }

    async fn read<'a>(
        &self,
        diags: &mut Diagnostics,
        mut config: FabricCapabilitiesState,
        _: ValueEmpty,
    ) -> Option<FabricCapabilitiesState> {
        if !valid(&config) {
            diags.root_error_short("Invalid discovery target or selection");
            return None;
        }
        let (Value::Value(engine), Value::Value(image)) = (&config.engine, &config.image) else {
            return Some(config.defer());
        };
        if [
            &config.metadata_env,
            &config.config_json,
            &config.config_provenance_json,
            &config.architecture,
            &config.operating_system,
            &config.image_id,
        ]
        .iter()
        .any(|value| matches!(value, Value::Unknown))
            || matches!(&config.filesystem_read, Value::Unknown)
            || matches!(&config.filesystem_read, Value::Value(paths) if paths.iter().any(|p| matches!(p, Value::Unknown)))
        {
            return Some(config.defer());
        }
        let (engine, image) = (engine.clone(), image.clone());
        config.runtime_json = Value::Value(String::new());
        config.launch_json = Value::Value(String::new());
        config.binaries_json = Value::Value("[]".into());
        let mut observation = if let Value::Value(name) = &config.metadata_env {
            nemoclaw_fabric::image_metadata::observe(&EnvironmentSecrets, name, &image)
        } else {
            observe_fabric(self.0.as_ref(), &engine, &image).await
        };
        if let Some(requirements) = requirements(&config).ok()? {
            if let Some(runtime) = observation
                .catalog
                .as_ref()
                .and_then(|catalog| catalog.runtime.as_ref())
            {
                let adapter_id = requirements.configuration["harness"]["adapter_id"]
                    .as_str()
                    .unwrap_or("");
                if runtime.binaries.contains_key(adapter_id) {
                    let binding = nemoclaw_openshell::runtime::RuntimeBinding {
                        runtime: runtime.clone(),
                        adapter_id: adapter_id.into(),
                    };
                    config.runtime_json = Value::Value(serde_json::to_string(&binding).ok()?);
                    // The agent's name is recorded in the launch for the provider.
                    let agent = requirements.configuration["metadata"]["name"]
                        .as_str()
                        .unwrap_or("");
                    config.launch_json =
                        Value::Value(serde_json::to_string(&binding.launch(agent)).ok()?);
                    config.binaries_json =
                        Value::Value(serde_json::to_string(binding.binaries()).ok()?);
                }
            }
            judge_image(
                &mut observation,
                &image,
                &requirements,
                known(&config.architecture),
                known(&config.operating_system),
            );
        }
        config.compatibility_status = Value::Value(
            match observation
                .compatibility
                .as_ref()
                .map(|report| report.status)
            {
                Some(Support::Supported) => "supported",
                Some(Support::Unsupported) => "unsupported",
                Some(Support::Unknown) | None => "unknown",
            }
            .into(),
        );
        config.available = Value::Value(observation.status == ObservationStatus::Available);
        config.status = Value::Value(
            match observation.status {
                ObservationStatus::Available => "available",
                ObservationStatus::Unavailable => "unavailable",
                ObservationStatus::Unknown => "unknown",
            }
            .into(),
        );
        match serde_json::to_string(&observation) {
            Ok(json) => config.observation_json = Value::Value(json),
            Err(_) => {
                diags.root_error_short("Discovery observation could not be encoded");
                return None;
            }
        }
        Some(config)
    }
}

/// Selects one harness from an image by adapter: the launch that starts it for
/// an agent, and a `ref` naming the harness.
pub struct FabricHarnessDataSource(pub Arc<dyn Engines>);

impl Default for FabricHarnessDataSource {
    fn default() -> Self {
        Self(FabricCapabilitiesDataSource::default().0)
    }
}

/// Inputs and outputs of `fabric_harness`.
#[derive(Default, Serialize, Deserialize)]
pub struct FabricHarnessState {
    engine: Value<String>,
    image: Value<String>,
    metadata_env: Value<String>,
    /// The pulled image's engine ID, as for `fabric_harnesses`.
    image_id: Value<String>,
    adapter_id: Value<String>,
    agent_name: Value<String>,
    launch_json: Value<String>,
    observation_json: Value<String>,
    available: Value<bool>,
    status: Value<String>,
    #[serde(rename = "ref")]
    reference: Value<BTreeMap<String, Value<String>>>,
}

/// The type `fabric_harness` refs carry.
pub use nemoclaw_fabric::agent::HARNESS_TYPE;

/// The image catalog's records for one adapter, which agents are planned against.
fn adapter_catalog(observation: &Value<String>, adapter_id: &str) -> Option<String> {
    let Value::Value(observation) = observation else {
        return None;
    };
    let observation: serde_json::Value = serde_json::from_str(observation).ok()?;
    let catalog =
        nemoclaw_fabric::catalog::FabricCatalog::from_json(&observation["catalog"].to_string())
            .ok()?;
    serde_json::to_string(&catalog.for_adapter(adapter_id)).ok()
}

/// Why a harness has no launch. An observation with no image ID read no image,
/// because its engine or metadata bundle failed or the image isn't present,
/// so it says nothing about the catalog label and its reason stands;
/// otherwise the image doesn't install this adapter's runtime.
fn unavailable_harness(state: &FabricHarnessState) -> String {
    let observation_reason = match (&state.status, &state.observation_json) {
        (Value::Value(status), Value::Value(observation)) if status != "available" => {
            serde_json::from_str::<serde_json::Value>(observation)
                .ok()
                .filter(|observation| {
                    observation["image_id"]
                        .as_str()
                        .is_none_or(|id| id.is_empty())
                })
                .and_then(|observation| observation["reason"].as_str().map(str::to_owned))
        }
        _ => None,
    };
    observation_reason.unwrap_or_else(|| {
        "The image's io.nemoclaw.fabric.catalog label declares no runtime for this adapter. Select an image that installs it; an image derived from a NemoClaw agent image must keep its base image's labels.".into()
    })
}

impl FabricHarnessState {
    /// The image read `fabric_harnesses` performs for this adapter and agent.
    fn catalog_read(&self) -> FabricCapabilitiesState {
        let config = match (&self.adapter_id, &self.agent_name) {
            (Value::Value(adapter), Value::Value(agent)) => Value::Value(
                serde_json::json!({
                    "schema_version": "fabric.agent/v1alpha1",
                    "metadata": {"name": agent},
                    "harness": {"adapter_id": adapter},
                })
                .to_string(),
            ),
            _ => Value::Unknown,
        };
        FabricCapabilitiesState {
            engine: self.engine.clone(),
            image: self.image.clone(),
            metadata_env: self.metadata_env.clone(),
            image_id: self.image_id.clone(),
            config_json: config,
            ..Default::default()
        }
    }
}

#[async_trait]
impl DataSource for FabricHarnessDataSource {
    type State<'a> = FabricHarnessState;
    type ProviderMetaState<'a> = ValueEmpty;

    fn schema(&self, _: &mut Diagnostics) -> Option<Schema> {
        use AttributeConstraint::{Computed, Optional, Required};
        use AttributeType::{Bool, String};
        let reference = AttributeType::Object(
            [
                nemoclaw_tofu::REF_TYPE,
                "adapter_id",
                "image",
                "catalog_json",
            ]
            .into_iter()
            .map(|name| (name.to_owned(), String))
            .collect(),
        );
        Some(Schema {
            version: 0,
            block: Block {
                attributes: [
                    ("engine", String, Optional),
                    ("image", String, Required),
                    ("metadata_env", String, Optional),
                    ("image_id", String, Optional),
                    ("adapter_id", String, Required),
                    ("agent_name", String, Required),
                    ("launch_json", String, Computed),
                    ("observation_json", String, Computed),
                    ("available", Bool, Computed),
                    ("status", String, Computed),
                    ("ref", reference, Computed),
                ]
                .into_iter()
                .map(|(name, attr_type, constraint)| {
                    (
                        name.into(),
                        Attribute {
                            attr_type,
                            constraint,
                            ..Default::default()
                        },
                    )
                })
                .collect(),
                ..Default::default()
            },
        })
    }

    async fn read<'a>(
        &self,
        diags: &mut Diagnostics,
        mut config: FabricHarnessState,
        meta: ValueEmpty,
    ) -> Option<FabricHarnessState> {
        let observed = FabricCapabilitiesDataSource(self.0.clone())
            .read(diags, config.catalog_read(), meta)
            .await?;
        config.observation_json = observed.observation_json;
        config.available = observed.available;
        config.status = observed.status;
        config.launch_json = observed.launch_json;
        let catalog = match &config.adapter_id {
            Value::Value(adapter) => adapter_catalog(&config.observation_json, adapter),
            _ => None,
        };
        config.reference = match (
            &config.adapter_id,
            &config.image,
            &config.launch_json,
            &catalog,
        ) {
            (Value::Value(adapter), Value::Value(image), Value::Value(_), Some(catalog)) => {
                Value::Value(
                    [
                        (nemoclaw_tofu::REF_TYPE, HARNESS_TYPE),
                        ("adapter_id", adapter.as_str()),
                        ("image", image.as_str()),
                        ("catalog_json", catalog.as_str()),
                    ]
                    .into_iter()
                    .map(|(name, value)| (name.to_owned(), Value::Value(value.to_owned())))
                    .collect(),
                )
            }
            _ => Value::Unknown,
        };
        // A known image without this adapter's runtime cannot launch it.
        if matches!(&config.launch_json, Value::Value(launch) if launch.is_empty()) {
            diags.root_error("Harness unavailable", unavailable_harness(&config));
            return None;
        }
        Some(config)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fabric_config() -> FabricCapabilitiesState {
        FabricCapabilitiesState {
            engine: Value::Value("unix:///does-not-exist/nemoclaw.sock".into()),
            image: Value::Value("image:fixture".into()),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn missing_cluster_metadata_is_rejected_before_discovery() {
        let source = FabricCapabilitiesDataSource::default();
        let missing_metadata = || {
            let mut config = fabric_config();
            config.engine = Value::Value(String::new());
            config.image = Value::Value(format!("registry/agent@sha256:{}", "a".repeat(64)));
            config.metadata_env = Value::Value(String::new());
            config
        };
        let mut validation = Diagnostics::default();
        assert!(
            source
                .validate(&mut validation, missing_metadata())
                .await
                .is_none()
        );
        assert!(!validation.errors.is_empty());
        let mut read = Diagnostics::default();
        assert!(
            source
                .read(&mut read, missing_metadata(), ValueEmpty::default())
                .await
                .is_none()
        );
        assert!(!read.errors.is_empty());
        assert!(!format!("{read:?}").contains("/does-not-exist"));
    }

    #[tokio::test]
    async fn metadata_discovery_never_falls_back_to_a_container_engine() {
        let source = FabricCapabilitiesDataSource::default();
        let mut config = fabric_config();
        config.image = Value::Value(format!("registry/agent@sha256:{}", "a".repeat(64)));
        config.metadata_env = Value::Value("NEMOCLAW_TEST_UNSET_METADATA_77A856B9".into());
        assert!(
            !valid(&config),
            "an engine and metadata reference are mutually exclusive"
        );
        config.engine = Value::Value(String::new());
        let mut diagnostics = Diagnostics::default();
        let output = source
            .read(&mut diagnostics, config, ValueEmpty::default())
            .await
            .unwrap();
        assert!(diagnostics.errors.is_empty());
        assert_eq!(known(&output.runtime_json), Some(""));
        let observation: serde_json::Value =
            serde_json::from_str(known(&output.observation_json).unwrap()).unwrap();
        assert_eq!(observation["source"], "verified_oci_metadata");
        assert_eq!(observation["status"], "unknown");
        assert!(!observation.to_string().contains("/does-not-exist"));
    }

    /// A harness whose metadata bundle can't be read names the bundle, not a
    /// catalog label that the image may well carry.
    #[tokio::test]
    async fn a_harness_without_its_metadata_bundle_names_the_bundle() {
        let mut diagnostics = Diagnostics::default();
        let output = FabricHarnessDataSource::default()
            .read(
                &mut diagnostics,
                FabricHarnessState {
                    engine: Value::Value(String::new()),
                    image: Value::Value(format!("registry/agent@sha256:{}", "a".repeat(64))),
                    metadata_env: Value::Value("NEMOCLAW_TEST_UNSET_METADATA_77A856B9".into()),
                    adapter_id: Value::Value("nvidia.fabric.openclaw".into()),
                    agent_name: Value::Value("assistant".into()),
                    ..Default::default()
                },
                ValueEmpty::default(),
            )
            .await;
        assert!(output.is_none());
        let errors = format!("{diagnostics:?}");
        assert!(
            errors.contains(
                "the image metadata bundle that NEMOCLAW_TEST_UNSET_METADATA_77A856B9 names is missing or invalid"
            ),
            "{errors}"
        );
        assert!(!errors.contains("io.nemoclaw.fabric.catalog"), "{errors}");
    }

    /// A harness whose image couldn't be read, here because its engine is
    /// unreachable, gives the observation's reason, not a catalog label that
    /// nothing read.
    #[tokio::test]
    async fn a_harness_whose_image_was_not_read_gives_the_observation_reason() {
        let mut diagnostics = Diagnostics::default();
        let output = FabricHarnessDataSource::default()
            .read(
                &mut diagnostics,
                FabricHarnessState {
                    engine: Value::Value("unix:///does-not-exist/nemoclaw.sock".into()),
                    image: Value::Value(format!("registry/agent@sha256:{}", "a".repeat(64))),
                    adapter_id: Value::Value("nvidia.fabric.openclaw".into()),
                    agent_name: Value::Value("assistant".into()),
                    ..Default::default()
                },
                ValueEmpty::default(),
            )
            .await;
        assert!(output.is_none());
        let errors = format!("{diagnostics:?}");
        assert!(errors.contains("Harness unavailable"), "{errors}");
        assert!(!errors.contains("io.nemoclaw.fabric.catalog"), "{errors}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn selected_image_checks_the_adapter_platform_and_missing_metadata_without_starting_containers()
     {
        use nemoclaw_fabric::catalog::{FabricCatalog, IMAGE_CATALOG_LABEL};
        let mut catalog = FabricCatalog::bundled();
        catalog
            .adapters
            .retain(|adapter| adapter.adapter_id() == "nvidia.fabric.langchain.deepagents");
        let mut runtime: serde_json::Value =
            serde_json::from_str(include_str!("../../../image/fabric/runtime.json")).unwrap();
        runtime["command"] = serde_json::json!(["/srv/fabric-agent-ctl"]);
        runtime["binaries"] = serde_json::json!({"nvidia.fabric.langchain.deepagents":["/srv/python3.99","/srv/bun"]});
        catalog.runtime = Some(serde_json::from_value(runtime).unwrap());
        let label = serde_json::to_string(&catalog).unwrap();
        let digest = format!("registry/agent@sha256:{}", "a".repeat(64));
        let served_digest = digest.clone();
        let fixture = crate::fixture::Fixture::start(move |request| {
            assert_eq!(request.method, "GET");
            assert!(request.path.starts_with("/images/"));
            assert!(request.body.is_empty());
            let mut image = serde_json::json!({"Id":"sha256:config", "Architecture":"arm64", "Os":"linux", "RepoDigests":[served_digest], "Config":{"Labels":{IMAGE_CATALOG_LABEL:label}}});
            if request.path.contains("missing") { image["Config"]["Labels"] = serde_json::json!({}); }
            Some((200, serde_json::to_vec(&image).unwrap()))
        }).await;
        let source = FabricCapabilitiesDataSource::default();
        for (settings, architecture, image, expected) in [
            (
                serde_json::json!({}),
                "aarch64",
                digest.as_str(),
                "supported",
            ),
            // Settings are Fabric's to check against the descriptor.
            (
                serde_json::json!({"unknown_setting":true}),
                "aarch64",
                digest.as_str(),
                "unsupported",
            ),
            (
                serde_json::json!({"interfaces":{"dashboard":{"port":9119}}}),
                "aarch64",
                digest.as_str(),
                "unsupported",
            ),
            (
                serde_json::json!({}),
                "amd64",
                digest.as_str(),
                "unsupported",
            ),
            (serde_json::json!({}), "aarch64", "missing:image", "unknown"),
        ] {
            let mut config = fabric_config();
            config.engine = Value::Value(fixture.endpoint.clone());
            config.image = Value::Value(image.into());
            config.config_json =
                Value::Value(serde_json::json!({"schema_version":"fabric.agent/v1alpha1","metadata":{"name":"main"},"harness":{"adapter_id":"nvidia.fabric.langchain.deepagents","settings":settings},"runtime":{},"models":{"default":{"provider":"openai","model":"fixture-model","base_url":"http://localhost/v1","api_key_env":"MODEL_KEY"}}}).to_string());
            // The data source reports the authored field, not Fabric's path.
            config.config_provenance_json = Value::Value(
                serde_json::json!({"harness.settings":"spec.sandboxes[main].harness.settings"})
                    .to_string(),
            );
            config.architecture = Value::Value(architecture.into());
            config.operating_system = Value::Value("linux".into());
            let mut diagnostics = Diagnostics::default();
            let output = source
                .read(&mut diagnostics, config, ValueEmpty::default())
                .await
                .unwrap();
            assert!(diagnostics.errors.is_empty());
            assert_eq!(known(&output.compatibility_status), Some(expected));
            let observation: serde_json::Value =
                serde_json::from_str(known(&output.observation_json).unwrap()).unwrap();
            assert_eq!(observation["compatibility"]["status"], expected);
            if settings.get("interfaces").is_some() {
                assert!(
                    observation["compatibility"]["checks"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|check| check["status"] == "unsupported"
                            && check["reason"]
                                .as_str()
                                .unwrap()
                                .starts_with("spec.sandboxes[main].harness.settings.interfaces")),
                    "{observation}"
                );
            }
            if image == "missing:image" {
                assert_eq!(known(&output.runtime_json), Some(""));
                assert_eq!(known(&output.binaries_json), Some("[]"));
            } else {
                let retained = nemoclaw_openshell::runtime::RuntimeBinding::from_json(
                    known(&output.runtime_json).unwrap(),
                )
                .unwrap();
                assert_eq!(
                    retained.command("status", &[]),
                    ["/srv/fabric-agent-ctl", "status"]
                );
                assert_eq!(
                    serde_json::from_str::<Vec<String>>(known(&output.binaries_json).unwrap())
                        .unwrap(),
                    ["/srv/python3.99", "/srv/bun"]
                );
            }
        }
    }
    #[test]
    fn serialized_state_matches_its_schema_even_for_absent_optional_inputs() {
        let serialized = serde_json::to_value(fabric_config()).unwrap();
        let schema = FabricCapabilitiesDataSource::default()
            .schema(&mut Diagnostics::default())
            .unwrap();
        assert_eq!(
            serialized.as_object().unwrap().len(),
            schema.block.attributes.len()
        );
        for field in schema.block.attributes.keys() {
            assert!(
                serialized.get(field).is_some(),
                "schema field omitted: {field}"
            );
        }
        assert!(serialized["config_json"].is_null());
        assert!(serialized["filesystem_read"].is_null());
    }

    #[test]
    fn requirements_are_the_configuration_and_the_policy_reads_as_separate_inputs() {
        let mut config = fabric_config();
        config.config_json = Value::Value(r#"{"harness":{"adapter_id":"a"}}"#.into());
        config.filesystem_read = Value::Value(vec![Value::Value("/srv".into())]);
        let required = requirements(&config).unwrap().unwrap();
        assert_eq!(required.configuration["harness"]["adapter_id"], "a");
        assert_eq!(required.filesystem_read, Some(vec!["/srv".into()]));

        config.filesystem_read = Value::Null;
        assert_eq!(
            requirements(&config).unwrap().unwrap().filesystem_read,
            None
        );
        config.config_json = Value::Null;
        assert!(requirements(&config).unwrap().is_none());
        config.config_json = Value::Value(r#"{"harness":{}}"#.into());
        assert!(requirements(&config).is_err(), "an adapter_id is required");
    }

    // An image without NemoClaw's catalog label, such as a derived image that
    // dropped its base's labels, fails with an error naming the label.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_image_without_the_catalog_label_names_it() {
        let digest = format!("registry/agent@sha256:{}", "b".repeat(64));
        let served = digest.clone();
        let fixture = crate::fixture::Fixture::start(move |_| {
            let image = serde_json::json!({"Id":"sha256:config", "Architecture":"arm64", "Os":"linux", "RepoDigests":[served], "Config":{"Labels":{}}});
            Some((200, serde_json::to_vec(&image).unwrap()))
        })
        .await;
        let source = FabricHarnessDataSource::default();
        let mut diagnostics = Diagnostics::default();
        let output = source
            .read(
                &mut diagnostics,
                FabricHarnessState {
                    engine: Value::Value(fixture.endpoint.clone()),
                    image: Value::Value(digest.clone()),
                    adapter_id: Value::Value("nvidia.fabric.pi".into()),
                    agent_name: Value::Value("travel".into()),
                    ..Default::default()
                },
                ValueEmpty::default(),
            )
            .await;
        assert!(output.is_none());
        let errors = format!("{diagnostics:?}");
        assert!(errors.contains("io.nemoclaw.fabric.catalog"), "{errors}");
        assert!(errors.contains("keep its base image's labels"), "{errors}");
    }

    /// An image the engine doesn't hold is reported, with known values, as
    /// unavailable: the plan that pulls it accepts that at plan time.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_absent_image_is_reported_unavailable() {
        let fixture = crate::fixture::Fixture::start(|request| {
            assert!(request.path.starts_with("/images/"));
            Some((404, br#"{"message":"No such image"}"#.to_vec()))
        })
        .await;
        let mut diagnostics = Diagnostics::default();
        let read = FabricCapabilitiesDataSource::default()
            .read(
                &mut diagnostics,
                FabricCapabilitiesState {
                    engine: Value::Value(fixture.endpoint.clone()),
                    image: Value::Value(format!("registry/agent@sha256:{}", "c".repeat(64))),
                    config_json: Value::Value(
                        r#"{"schema_version":"fabric.agent/v1alpha1","metadata":{"name":"main"},"harness":{"adapter_id":"nvidia.fabric.hermes"}}"#.into(),
                    ),
                    ..Default::default()
                },
                ValueEmpty::default(),
            )
            .await
            .unwrap();
        assert!(matches!(&read.runtime_json, Value::Value(runtime) if runtime.is_empty()));
        assert!(matches!(&read.status, Value::Value(status) if status == "unavailable"));
        assert!(matches!(read.observation_json, Value::Value(_)));
    }

    /// The read after a pull waits for the pulled image's ID, without
    /// reaching the engine, and so does the harness the agent takes.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_read_waits_for_the_image_the_plan_pulls() {
        let fixture = crate::fixture::Fixture::start(|request| {
            panic!(
                "the engine was read before the image was pulled: {}",
                request.path
            )
        })
        .await;
        let image = Value::Value(format!("registry/agent@sha256:{}", "d".repeat(64)));
        let mut diagnostics = Diagnostics::default();
        let read = FabricCapabilitiesDataSource::default()
            .read(
                &mut diagnostics,
                FabricCapabilitiesState {
                    engine: Value::Value(fixture.endpoint.clone()),
                    image: image.clone(),
                    image_id: Value::Unknown,
                    ..Default::default()
                },
                ValueEmpty::default(),
            )
            .await
            .unwrap();
        assert!(matches!(read.runtime_json, Value::Unknown));
        let harness = FabricHarnessDataSource::default()
            .read(
                &mut diagnostics,
                FabricHarnessState {
                    engine: Value::Value(fixture.endpoint.clone()),
                    image,
                    image_id: Value::Unknown,
                    adapter_id: Value::Value("nvidia.fabric.hermes".into()),
                    agent_name: Value::Value("main".into()),
                    ..Default::default()
                },
                ValueEmpty::default(),
            )
            .await
            .unwrap();
        assert!(matches!(harness.reference, Value::Unknown));
        assert!(diagnostics.errors.is_empty(), "{diagnostics:?}");
    }

    // The fake engine listens on a Unix socket, as the test above.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_harness_selects_one_adapter_and_launches_the_named_agent() {
        use nemoclaw_fabric::catalog::{FabricCatalog, IMAGE_CATALOG_LABEL};
        let mut catalog = FabricCatalog::bundled();
        // The image runtime lists executables for every adapter it installs.
        catalog
            .adapters
            .retain(|adapter| adapter.adapter_id() == "nvidia.fabric.pi");
        let mut runtime: serde_json::Value =
            serde_json::from_str(include_str!("../../../image/fabric/runtime.json")).unwrap();
        runtime["command"] = serde_json::json!(["/srv/fabric-agent-ctl"]);
        runtime["binaries"] = serde_json::json!({"nvidia.fabric.pi":["/srv/python3.99","/srv/pi"]});
        catalog.runtime = Some(serde_json::from_value(runtime).unwrap());
        let label = serde_json::to_string(&catalog).unwrap();
        let digest = format!("registry/agent@sha256:{}", "a".repeat(64));
        let served = digest.clone();
        let fixture = crate::fixture::Fixture::start(move |_| {
            let image = serde_json::json!({"Id":"sha256:config", "Architecture":"arm64", "Os":"linux", "RepoDigests":[served], "Config":{"Labels":{IMAGE_CATALOG_LABEL:label}}});
            Some((200, serde_json::to_vec(&image).unwrap()))
        })
        .await;
        let source = FabricHarnessDataSource::default();
        let harness = |adapter: &str| FabricHarnessState {
            engine: Value::Value(fixture.endpoint.clone()),
            image: Value::Value(digest.clone()),
            adapter_id: Value::Value(adapter.into()),
            agent_name: Value::Value("travel".into()),
            ..Default::default()
        };
        let mut diagnostics = Diagnostics::default();
        let output = source
            .read(
                &mut diagnostics,
                harness("nvidia.fabric.pi"),
                ValueEmpty::default(),
            )
            .await;
        let output = output.unwrap_or_else(|| panic!("{diagnostics:?}"));
        assert!(diagnostics.errors.is_empty(), "{diagnostics:?}");
        let launch =
            nemoclaw_openshell::runtime::Launch::from_json(known(&output.launch_json).unwrap())
                .unwrap();
        assert_eq!(launch.command, ["/srv/fabric-agent-ctl", "serve"]);
        assert_eq!(launch.binaries, ["/srv/python3.99", "/srv/pi"]);
        let Value::Value(reference) = &output.reference else {
            panic!("the harness has a ref")
        };
        assert_eq!(reference["type"], Value::Value(HARNESS_TYPE.into()));
        assert_eq!(
            reference["adapter_id"],
            Value::Value("nvidia.fabric.pi".into())
        );
        assert_eq!(reference["image"], Value::Value(digest.clone()));
        // Agents using the harness are planned against its catalog records.
        let Value::Value(catalog) = &reference["catalog_json"] else {
            panic!("the harness ref carries its catalog")
        };
        let catalog = nemoclaw_fabric::catalog::FabricCatalog::from_json(catalog).unwrap();
        assert_eq!(
            catalog
                .adapters
                .iter()
                .map(|adapter| adapter.adapter_id())
                .collect::<Vec<_>>(),
            ["nvidia.fabric.pi"]
        );
        // An adapter the image does not install has no launch.
        let mut diagnostics = Diagnostics::default();
        assert!(
            source
                .read(
                    &mut diagnostics,
                    harness("nvidia.fabric.codex"),
                    ValueEmpty::default()
                )
                .await
                .is_none()
        );
        let errors = format!("{diagnostics:?}");
        assert!(errors.contains("Harness unavailable"), "{errors}");
        assert!(errors.contains("io.nemoclaw.fabric.catalog"), "{errors}");
    }
}

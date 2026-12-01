// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! A fixture `nemoclaw` provider whose `provider` and `inference_service`
//! resources keep their state in files under `NEMOCLAW_FIXTURE_DIR`, so tests
//! drive OpenTofu through read failures, drift, absence, and partial creation.
//! The `mode` file there selects the behavior.
//!
//! Its `workspace` exports a `ref` and its `sandbox` takes one, each in its own
//! `<kind>.json` file, so tests drive references between resources.

use async_trait::async_trait;
use nemoclaw_sdk::ObservationError;
use nemoclaw_tofu::{Backend, Definition, Mutation, ResourceAdapter, Row, StructuredAdapter};
use std::{collections::HashMap, fs, path::PathBuf, sync::Arc};
use tf_provider::{Diagnostics, DynamicResource, Provider, schema::Schema, value::ValueEmpty};

struct Fixture {
    directory: PathBuf,
}
/// Resource kinds that keep their state in their own file.
const REFERENCE_KINDS: [&str; 2] = ["workspace", "sandbox"];

impl Fixture {
    fn mode(&self) -> String {
        fs::read_to_string(self.directory.join("mode")).unwrap()
    }
    fn file(&self, kind: &str) -> PathBuf {
        self.directory.join(if REFERENCE_KINDS.contains(&kind) {
            format!("{kind}.json")
        } else {
            "resource.json".into()
        })
    }
}
#[async_trait]
impl Backend for Fixture {
    async fn plan(
        &self,
        kind: &str,
        desired: &Row,
        _: Option<&Row>,
    ) -> Result<(), nemoclaw_sdk::Error> {
        if kind != "inference_service" {
            return Ok(());
        }
        if self.mode() == "capacity-unavailable" {
            return Err(ObservationError::Transport.into());
        }
        let spec: nemoclaw_sdk::managed::Spec = serde_json::from_str(&desired["spec"]).unwrap();
        let definition: nemoclaw_sdk::services::ServiceDefinition =
            serde_json::from_str(&spec.process.unwrap().configuration).unwrap();
        let nemoclaw_sdk::services::ServiceDefinition::Vllm(service) = definition else {
            panic!("expected vLLM")
        };
        use nemoclaw_runtime::{hardware::Capacity, hardware::GIB, hardware::Gpu};
        let mut capacity = Capacity {
            architecture: "arm64".into(),
            total: 128 * GIB,
            available: 120 * GIB,
            disk_free: 500 * GIB,
            ..Default::default()
        };
        capacity.set_gpus(vec![Gpu {
            index: 0,
            uuid: "GPU-00000000-0000-0000-0000-000000000000".into(),
            pci_device_id: None,
            name: "NVIDIA GB10".into(),
            driver_major: if self.mode() == "old-driver" {
                570
            } else {
                610
            },
            compute_capability: 121,
            memory: None,
        }]);
        nemoclaw_runtime::vllm::hardware_capacity::check_memory(&service, &capacity, false)
            .map_err(Into::into)
    }
    async fn read(&self, kind: &str, _: &Row, _: bool) -> Result<Option<Row>, ObservationError> {
        let mode = self.mode();
        if mode == "read-error" {
            return Err(ObservationError::Transport);
        }
        if mode == "absent" {
            return Ok(None);
        }
        let bytes = match fs::read(self.file(kind)) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(ObservationError::Transport),
        };
        let mut row: Row =
            serde_json::from_slice(&bytes).map_err(|_| ObservationError::Incomplete)?;
        if mode == "partial" {
            row.remove("id");
        }
        if mode == "foreign" {
            row.insert("owner".into(), "someone-else".into());
        }
        Ok(Some(row))
    }
    async fn ensure(&self, kind: &str, want: &Row) -> Mutation {
        let mut row = want.clone();
        // A new workspace identity is a new object, so its ID follows the name.
        let id = if REFERENCE_KINDS.contains(&kind) {
            format!("{kind}-{}", want["name"])
        } else {
            "fixture-id".into()
        };
        row.insert("id".into(), id);
        fs::write(self.file(kind), serde_json::to_vec(&row).unwrap()).unwrap();
        if self.mode() == "create-error" {
            Mutation::partial(row, ObservationError::Transport)
        } else {
            Mutation::complete(row)
        }
    }
    async fn remove(&self, kind: &str, _: &Row, _: bool) -> Result<(), ObservationError> {
        fs::remove_file(self.file(kind)).map_err(|_| ObservationError::Transport)
    }
}
struct FixtureProvider {
    backend: Arc<Fixture>,
}
#[async_trait]
impl Provider for FixtureProvider {
    type Config<'a> = ValueEmpty;
    type MetaState<'a> = ValueEmpty;
    fn schema(&self, _: &mut Diagnostics) -> Option<Schema> {
        Some(Schema {
            version: 0,
            block: Default::default(),
        })
    }
    fn get_resources(
        &self,
        _: &mut Diagnostics,
    ) -> Option<HashMap<String, Box<dyn DynamicResource>>> {
        let definition = Definition::new(
            "provider",
            &["name", "owner", "generation", "endpoint"],
            &["endpoint"],
        );
        Some(HashMap::from([
            (
                "provider".into(),
                Box::new(ResourceAdapter::new(definition, self.backend.clone()))
                    as Box<dyn DynamicResource>,
            ),
            (
                "inference_service".into(),
                Box::new(ResourceAdapter::new(
                    Definition::new("inference_service", &["spec"], &[])
                        .validate_spec(nemoclaw_sdk::services::validate_resource_spec),
                    self.backend.clone(),
                )) as Box<dyn DynamicResource>,
            ),
            (
                "workspace".into(),
                Box::new(StructuredAdapter(ResourceAdapter::new(
                    Definition::new("workspace", &["name", "label"], &[])
                        .exports("nemoclaw_workspace", &["name", "label", "id"]),
                    self.backend.clone(),
                ))) as Box<dyn DynamicResource>,
            ),
            (
                "sandbox".into(),
                Box::new(StructuredAdapter(ResourceAdapter::new(
                    Definition::new("sandbox", &["name", "workspace", "workspace_label"], &[])
                        .references(
                            "workspace",
                            "nemoclaw_workspace",
                            &[("name", "workspace"), ("label", "workspace_label")],
                        ),
                    self.backend.clone(),
                ))) as Box<dyn DynamicResource>,
            ),
        ]))
    }
}
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let directory =
        PathBuf::from(std::env::var_os("NEMOCLAW_FIXTURE_DIR").ok_or("missing fixture directory")?);
    tf_provider::serve(
        "nemoclaw",
        FixtureProvider {
            backend: Arc::new(Fixture { directory }),
        },
    )
    .await?;
    Ok(())
}

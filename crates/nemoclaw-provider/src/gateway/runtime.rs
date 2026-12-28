// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Computes a Docker gateway container's launch from typed settings.

use async_trait::async_trait;
use nemoclaw_sdk::managed::{
    APF_CA_FILE, ApfRegistration, GatewayLaunch, docker_gateway_config, docker_gateway_launch,
};
use serde::{Deserialize, Serialize};
use tf_provider::{
    DataSource, Diagnostics,
    schema::{Attribute, AttributeConstraint, AttributeType, Block, Description, Schema},
    value::{Value, ValueEmpty},
};

pub(crate) struct GatewayRuntimeDataSource;

#[derive(Default, Serialize, Deserialize)]
pub(crate) struct GatewayRuntimeState {
    name: Value<String>,
    endpoint: Value<String>,
    data_path: Value<String>,
    mountpoint: Value<String>,
    config: Value<String>,
    apf_endpoint: Value<String>,
    apf_ca_env: Value<String>,
    additional_ca_bundle_env: Value<String>,
    openshell_telemetry: Value<String>,
    entrypoint: Value<Vec<Value<String>>>,
    command: Value<Vec<Value<String>>>,
    env: Value<Vec<Value<String>>>,
    config_file: Value<String>,
    apf_ca: Value<String>,
    additional_ca_bundle: Value<String>,
}

/// The PEM certificate at the path that `variable` names in the caller's
/// environment.
fn read_ca(
    variable: &str,
    environment: impl Fn(&str) -> Option<String>,
) -> Result<String, nemoclaw_sdk::Error> {
    let path = environment(variable)
        .filter(|path| !path.is_empty())
        .ok_or(nemoclaw_sdk::Error::Conflict(
            "the environment variable that policyAuthority.apf.tls.ca names is not set",
        ))?;
    let pem = std::fs::read_to_string(path).map_err(|_| {
        nemoclaw_sdk::Error::Conflict(
            "cannot read the CA file that policyAuthority.apf.tls.ca names",
        )
    })?;
    if pem.contains("-----BEGIN CERTIFICATE-----") && !pem.contains("PRIVATE KEY") {
        Ok(pem)
    } else {
        Err(nemoclaw_sdk::Error::Conflict(
            "the file that policyAuthority.apf.tls.ca names must hold PEM certificates only",
        ))
    }
}

/// A string input, empty when null, or `None` while unknown.
fn known(value: &Value<String>) -> Option<String> {
    match value {
        Value::Value(value) => Some(value.clone()),
        Value::Null => Some(String::new()),
        Value::Unknown => None,
    }
}

impl GatewayRuntimeState {
    /// The launch, or `None` while any input is unknown.
    fn launch(&self) -> Option<Result<GatewayLaunch, nemoclaw_sdk::Error>> {
        let (name, endpoint, data_path, telemetry) = (
            known(&self.name)?,
            known(&self.endpoint)?,
            known(&self.data_path)?,
            known(&self.openshell_telemetry)?,
        );
        let telemetry = match telemetry.as_str() {
            "" => None,
            "true" => Some(true),
            "false" => Some(false),
            _ => {
                return Some(Err(nemoclaw_sdk::Error::Conflict(
                    "openshell_telemetry must be true or false",
                )));
            }
        };
        let home = if known(&self.additional_ca_bundle_env)?.is_empty() {
            None
        } else {
            Some(known(&self.mountpoint)?)
        };
        Some(docker_gateway_launch(
            &name,
            &endpoint,
            &data_path,
            telemetry,
            home.as_deref(),
        ))
    }

    /// The configuration file, or `None` while any input is unknown.
    fn config_file(&self) -> Option<Result<String, nemoclaw_sdk::Error>> {
        let (name, data_path, config, endpoint, ca_env) = (
            known(&self.name)?,
            known(&self.data_path)?,
            known(&self.config)?,
            known(&self.apf_endpoint)?,
            known(&self.apf_ca_env)?,
        );
        let apf = (!endpoint.is_empty()).then(|| ApfRegistration {
            endpoint,
            ca: (!ca_env.is_empty()).then(|| format!("{data_path}/{APF_CA_FILE}")),
        });
        Some(docker_gateway_config(
            &name,
            &data_path,
            &config,
            apf.as_ref(),
            !known(&self.additional_ca_bundle_env)?.is_empty(),
        ))
    }

    fn destination_ca(
        &self,
        environment: impl Fn(&str) -> Option<String>,
    ) -> Option<Result<String, nemoclaw_sdk::Error>> {
        let variable = known(&self.additional_ca_bundle_env)?;
        Some(if variable.is_empty() {
            Ok(String::new())
        } else if let Some(path) = environment(&variable).filter(|path| !path.is_empty()) {
            nemoclaw_sdk::managed::read_destination_ca(std::path::Path::new(&path))
        } else {
            Err(nemoclaw_sdk::Error::Conflict(
                "the environment variable that target.docker.additionalCaBundle names is not set",
            ))
        })
    }

    /// APF's CA certificate, empty without one, or `None` while unknown.
    fn apf_ca(
        &self,
        environment: impl Fn(&str) -> Option<String>,
    ) -> Option<Result<String, nemoclaw_sdk::Error>> {
        let variable = known(&self.apf_ca_env)?;
        Some(if variable.is_empty() {
            Ok(String::new())
        } else {
            read_ca(&variable, environment)
        })
    }
}

fn list(values: Vec<String>) -> Value<Vec<Value<String>>> {
    Value::Value(values.into_iter().map(Value::Value).collect())
}

#[async_trait]
impl DataSource for GatewayRuntimeDataSource {
    type State<'a> = GatewayRuntimeState;
    type ProviderMetaState<'a> = ValueEmpty;

    fn schema(&self, _: &mut Diagnostics) -> Option<Schema> {
        use AttributeConstraint::{Computed, Optional, Required};
        let attribute = |attr_type, constraint, description: &str| Attribute {
            attr_type,
            constraint,
            description: Description::plain(description.to_owned()),
            ..Default::default()
        };
        let string =
            |constraint, description| attribute(AttributeType::String, constraint, description);
        let strings = |description| {
            attribute(
                AttributeType::List(Box::new(AttributeType::String)),
                Computed,
                description,
            )
        };
        Some(Schema {
            version: 0,
            block: Block {
                attributes: [
                    ("name", string(Required, "Gateway name: nc-, 16 lowercase hexadecimal characters, a hyphen, and a lowercase name.")),
                    ("endpoint", string(Required, "Gateway HTTP origin with a loopback address and an unprivileged port.")),
                    ("data_path", string(Required, "Absolute data path returned by the gateway's storage.")),
                    ("mountpoint", string(Optional, "Docker host mountpoint of the gateway volume, required with additional_ca_bundle_env.")),
                    ("entrypoint", strings("The container's entrypoint.")),
                    ("command", strings("The container's command.")),
                    ("env", strings("The container's environment.")),
                    ("config", string(Optional, "Authored OpenShell gateway tables as JSON, in the chart's gatewayConfig format.")),
                    ("apf_endpoint", string(Optional, "APF's gRPC origin, when NemoClaw registers APF as the gateway's interceptor and provider-profile source.")),
                    ("apf_ca_env", string(Optional, "Caller environment variable naming the CA certificate file that verifies APF.")),
                    ("additional_ca_bundle_env", string(Optional, "Caller environment variable naming a PEM file of additional CAs for sandbox HTTPS destinations.")),
                    ("additional_ca_bundle", string(Computed, "Public certificates for the Docker gateway upload, empty when omitted. OpenTofu stores them in state.")),
                    ("openshell_telemetry", string(Optional, "Whether the gateway sends OpenShell telemetry, true or false, as the deployment decided when it was compiled; omitted, the container keeps OpenShell's default.")),
                    ("config_file", string(Computed, "The gateway's OpenShell configuration file.")),
                    ("apf_ca", string(Computed, "APF's CA certificate, copied into the gateway's storage; empty without one.")),
                ]
                .into_iter()
                .map(|(name, attribute)| (name.into(), attribute))
                .collect(),
                description: Description::plain(
                    "Computes a Docker gateway container's launch from typed settings without contacting any host.",
                ),
                ..Default::default()
            },
        })
    }

    async fn validate<'a>(
        &self,
        diags: &mut Diagnostics,
        config: GatewayRuntimeState,
    ) -> Option<()> {
        if let Some(Err(error)) = config.launch() {
            diags.root_error("Invalid Docker gateway settings", error.to_string());
            return None;
        }
        if let Some(Err(error)) = config.config_file() {
            diags.root_error("Invalid Docker gateway configuration", error.to_string());
            return None;
        }
        Some(())
    }

    async fn read<'a>(
        &self,
        diags: &mut Diagnostics,
        mut config: GatewayRuntimeState,
        _: ValueEmpty,
    ) -> Option<GatewayRuntimeState> {
        let ca = config.apf_ca(|name| std::env::var(name).ok());
        let destination_ca = config.destination_ca(|name| std::env::var(name).ok());
        match (config.launch(), config.config_file(), ca, destination_ca) {
            (Some(Ok(launch)), Some(Ok(file)), Some(Ok(ca)), Some(Ok(bundle))) => {
                config.entrypoint = list(launch.entrypoint);
                config.command = list(launch.command);
                config.env = list(launch.env);
                config.config_file = Value::Value(file);
                config.apf_ca = Value::Value(ca);
                config.additional_ca_bundle = Value::Value(bundle);
                Some(config)
            }
            (Some(Err(error)), _, _, _)
            | (_, Some(Err(error)), _, _)
            | (_, _, Some(Err(error)), _)
            | (_, _, _, Some(Err(error))) => {
                diags.root_error("Invalid Docker gateway settings", error.to_string());
                None
            }
            _ => {
                diags.root_error_short("Docker gateway settings are not yet known");
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(config: Value<String>) -> GatewayRuntimeState {
        GatewayRuntimeState {
            name: Value::Value("nc-0123456789abcdef-gateway".into()),
            endpoint: Value::Value("http://127.0.0.1:17671".into()),
            data_path: Value::Value("/var/lib/docker/volumes/data/_data".into()),
            config,
            ..Default::default()
        }
    }

    #[test]
    fn the_configuration_file_holds_owned_keys_and_authored_tables() {
        let file = state(Value::Value(
            r#"{"openshell.gateway":{"log_level":"debug"}}"#.into(),
        ))
        .config_file()
        .unwrap()
        .unwrap();
        for line in [
            "log_level = \"debug\"",
            "sandbox_label = \"nc-0123456789abcdef-gateway\"",
            "kid_path = \"/var/lib/docker/volumes/data/_data/tls/jwt/kid\"",
        ] {
            assert!(file.contains(line), "{line}: {file}");
        }
        let owned = state(Value::Null).config_file().unwrap().unwrap();
        assert!(!owned.contains("log_level"), "{owned}");
    }

    #[test]
    fn an_authored_table_that_replaces_an_owned_key_is_rejected() {
        let result = state(Value::Value(
            r#"{"openshell.gateway":{"disable_tls":false}}"#.into(),
        ))
        .config_file()
        .unwrap();
        assert!(result.is_err());
    }

    #[test]
    fn the_file_waits_for_unknown_inputs() {
        assert!(state(Value::Unknown).config_file().is_none());
    }

    #[test]
    fn destination_ca_is_independent_of_apf_and_clears_on_removal() {
        let mut gateway = state(Value::Null);
        gateway.additional_ca_bundle_env = Value::Unknown;
        assert!(gateway.config_file().is_none());
        gateway.additional_ca_bundle_env = Value::Value("DESKTOP_CA_FILE".into());
        assert!(gateway.launch().unwrap().is_err(), "no mountpoint");
        gateway.mountpoint = Value::Value("/var/lib/docker/volumes/foreign/_data".into());
        assert!(gateway.launch().unwrap().is_err(), "foreign volume");
        gateway.mountpoint =
            Value::Value("/var/lib/docker/volumes/nc-0123456789abcdef-gateway-data/_data".into());
        let launch = gateway.launch().unwrap().unwrap();
        assert!(
            launch.env.contains(
                &"XDG_STATE_HOME=/var/lib/docker/volumes/nc-0123456789abcdef-gateway-data/_data"
                    .into()
            ),
            "the Docker driver socket needs a short path"
        );
        let config = gateway.config_file().unwrap().unwrap();
        assert!(
            !config.contains("credential_storage"),
            "keep the existing credential store"
        );
        assert!(
            config.contains("[openshell.supervisor.network]"),
            "{config}"
        );
        assert!(
            config.contains(nemoclaw_sdk::managed::DESTINATION_CA_FILE),
            "{config}"
        );
        assert!(gateway.destination_ca(|_| None).unwrap().is_err());
        assert_eq!(gateway.apf_ca(|_| None).unwrap().unwrap(), "");
        gateway.additional_ca_bundle_env = Value::Null;
        assert!(
            !gateway
                .config_file()
                .unwrap()
                .unwrap()
                .contains("additional_ca_bundle")
        );
        assert_eq!(gateway.destination_ca(|_| None).unwrap().unwrap(), "");
    }

    #[test]
    fn apf_is_registered_with_its_ca_in_the_gateway_storage() {
        let mut state = state(Value::Null);
        state.apf_endpoint = Value::Value("https://host.docker.internal:18202".into());
        state.apf_ca_env = Value::Value("APF_CA_FILE".into());
        let file = state.config_file().unwrap().unwrap();
        for line in [
            "grpc_endpoint = \"https://host.docker.internal:18202\"",
            "tls_ca_cert_path = \"/var/lib/docker/volumes/data/_data/apf/ca.pem\"",
            "type = \"interceptor\"",
        ] {
            assert!(file.contains(line), "{line}: {file}");
        }
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("ca.pem");
        let pem = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
        std::fs::write(&path, pem).unwrap();
        let path = path.to_string_lossy().into_owned();
        let lookup = |name: &str| (name == "APF_CA_FILE").then(|| path.clone());
        assert_eq!(state.apf_ca(lookup).unwrap().unwrap(), pem);
        assert!(state.apf_ca(|_| None).unwrap().is_err(), "unset variable");
        std::fs::write(&path, "-----BEGIN PRIVATE KEY-----\n").unwrap();
        assert!(state.apf_ca(lookup).unwrap().is_err(), "a key is not a CA");
        state.apf_ca_env = Value::Null;
        assert_eq!(state.apf_ca(lookup).unwrap().unwrap(), "");
        assert!(
            !state
                .config_file()
                .unwrap()
                .unwrap()
                .contains("tls_ca_cert_path")
        );
    }
}

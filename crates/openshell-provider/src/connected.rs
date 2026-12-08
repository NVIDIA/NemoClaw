// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use nemoclaw_openshell::fields::{self, api, inference as inference_fields, sandbox};
use nemoclaw_openshell::{RejectableOperation, remote_rejection};
use std::{collections::HashMap, time::Duration};

fn value<'a>(row: &'a Row, field: &str) -> &'a str {
    row.get(field).map(String::as_str).unwrap_or("")
}

fn labels(want: &Row) -> HashMap<String, String> {
    [
        (OWNER.into(), value(want, fields::OWNER).into()),
        (GENERATION.into(), value(want, fields::GENERATION).into()),
    ]
    .into()
}

pub(super) fn create_sandbox_request(
    want: &Row,
    grants: &network::ClusterGrants,
) -> Result<proto::CreateSandboxRequest, ObservationError> {
    let launch = agent::launch(want)?;
    Ok(proto::CreateSandboxRequest {
        name: value(want, fields::NAME).into(),
        workspace_scope: Some(proto::workspace_selector(value(want, fields::WORKSPACE))),
        labels: labels(want),
        annotations: [
            (
                agent::LAUNCH.into(),
                value(want, sandbox::LAUNCH_JSON).into(),
            ),
            (
                agent::POLICY.into(),
                value(want, sandbox::POLICY_JSON).into(),
            ),
        ]
        .into_iter()
        .chain(
            Some(value(want, crate::POLICY_AUTHORITY))
                .filter(|authority| !authority.is_empty())
                .map(|authority| (crate::POLICY_AUTHORITY_ANNOTATION.into(), authority.into())),
        )
        .collect(),
        spec: Some(proto::SandboxSpec {
            template: Some(proto::SandboxTemplate {
                image: value(want, sandbox::IMAGE).into(),
                driver_config: crate::driver_config::request(value(
                    want,
                    sandbox::DRIVER_CONFIG_JSON,
                ))?,
                resources: crate::limits::request(
                    value(want, sandbox::CPU),
                    value(want, sandbox::MEMORY),
                ),
                ..Default::default()
            }),
            resource_requirements: crate::gpu::request(value(want, sandbox::GPU_COUNT))?,
            command: launch.command,
            providers: inference::provider_names(value(want, sandbox::PROVIDER_NAMES_JSON))?,
            environment: inference_environment(want)?.into_iter().collect(),
            policy: Some(network::granted_row_policy(want, grants)?),
            ..Default::default()
        }),
        service_exposures: crate::services::request(value(want, crate::services::FIELD))?,
        ..Default::default()
    })
}

impl ConnectedOpenShellGateway {
    pub(crate) async fn gateway_capabilities(
        &self,
    ) -> Result<nemoclaw_openshell::GatewayCapabilities, ObservationError> {
        nemoclaw_openshell::capabilities(&self.client).await
    }

    async fn provider(&self, want: &Row) -> Result<proto::Provider, ObservationError> {
        let is_api = value(want, "provider_type") == "api";
        let (kind, endpoint_key, secret_key) = match value(want, "provider_type") {
            "api"
                if value(want, "profile_name")
                    == format!("nemoclaw-api-{}", value(want, fields::NAME))
                    && !value(want, fields::CREDENTIAL_ENV).is_empty() =>
            {
                ("api", nemoclaw_openshell::api::ENDPOINTS_CONFIG, "")
            }
            "" => ("openai", "OPENAI_BASE_URL", "OPENAI_API_KEY"),
            "anthropic" => ("anthropic", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY"),
            _ => return Err(ObservationError::Query),
        };
        let native = !is_api;
        let source = value(want, fields::CREDENTIAL_SOURCE);
        let profile = if value(want, crate::POLICY_AUTHORITY) == "apf" {
            // The registration takes APF's profile as its type and gives the
            // credential to it; the resource checked that the profile delivers
            // it in the variable NemoClaw tells the agent to read.
            let id = if native {
                format!("nemoclaw-inference-{}", value(want, fields::NAME))
            } else {
                value(want, "profile_name").into()
            };
            Some(
                self.apf_profile(value(want, fields::WORKSPACE), &id)
                    .await?
                    .ok_or(ObservationError::BindingMismatch)?,
            )
        } else if is_api {
            let bound = self
                .observe_profile(
                    value(want, fields::WORKSPACE),
                    value(want, "profile_name"),
                    false,
                )
                .await?
                .ok_or(ObservationError::BindingMismatch)?;
            if [
                fields::OWNER,
                fields::GENERATION,
                api::ENDPOINTS_JSON,
                fields::SANDBOX_ENV,
            ]
            .iter()
            .any(|field| value(&bound, field) != value(want, field))
                || !source.is_empty()
            {
                return Err(ObservationError::BindingMismatch);
            }
            Some(profile::api_definition(&bound)?)
        } else if native {
            let id = format!("nemoclaw-inference-{}", value(want, fields::NAME));
            let bound = self
                .observe_profile(value(want, fields::WORKSPACE), &id, false)
                .await?
                .ok_or(ObservationError::BindingMismatch)?;
            let authenticated =
                !source.is_empty() || !value(want, fields::CREDENTIAL_ENV).is_empty();
            let mut profile_fields = bound.clone();
            profile_fields.insert(
                inference_fields::ENDPOINT.into(),
                value(want, inference_fields::ENDPOINT).into(),
            );
            profile_fields.insert("provider_type".into(), value(want, "provider_type").into());
            profile_fields.insert("authenticated".into(), authenticated.to_string());
            let profile = if profile::cluster_source(&profile_fields, self.services.as_ref())? {
                nemoclaw_openshell::profile::cluster_definition(
                    value(want, fields::NAME),
                    value(want, inference_fields::ENDPOINT),
                    kind.parse().map_err(|_| ObservationError::Query)?,
                    authenticated,
                    &[],
                )?
            } else {
                inference_profile(
                    value(want, fields::NAME),
                    value(want, inference_fields::ENDPOINT),
                    kind.parse().map_err(|_| ObservationError::Query)?,
                    authenticated,
                )?
            };
            if [
                fields::OWNER,
                fields::GENERATION,
                inference_fields::ENDPOINT,
                "provider_type",
            ]
            .iter()
            .any(|key| value(&bound, key) != value(want, key))
                || value(&bound, "authenticated")
                    != if profile.credentials.is_empty() {
                        "false"
                    } else {
                        "true"
                    }
            {
                return Err(ObservationError::BindingMismatch);
            }
            Some(profile)
        } else {
            None
        };
        let credential = if !source.is_empty() {
            if !value(want, fields::CREDENTIAL_ENV).is_empty() {
                return Err(ObservationError::BindingMismatch);
            }
            self.services
                .resolve_credential_source(
                    source,
                    value(want, fields::OWNER),
                    value(want, inference_fields::ENDPOINT),
                )
                .await?
        } else {
            match value(want, fields::CREDENTIAL_ENV) {
                "" => "empty".into(),
                reference => self.secrets.resolve(reference)?,
            }
        };
        let mut labels = labels(want);
        labels.insert(
            CREDENTIAL.into(),
            value(want, fields::CREDENTIAL_ENV).into(),
        );
        Ok(proto::Provider {
            metadata: Some(proto::ObjectMeta {
                name: value(want, fields::NAME).into(),
                labels,
                annotations: credential_metadata::pack(source)?,
                ..Default::default()
            }),
            r#type: profile
                .as_ref()
                .map(|p| p.id.clone())
                .unwrap_or_else(|| kind.into()),
            profile_workspace: value(want, fields::WORKSPACE).into(),
            config: if endpoint_key.is_empty() {
                Default::default()
            } else {
                // An API records its endpoint list; inference its server.
                let endpoint = if is_api {
                    api::ENDPOINTS_JSON
                } else {
                    inference_fields::ENDPOINT
                };
                [(endpoint_key.into(), value(want, endpoint).into())].into()
            },
            credentials: match profile {
                Some(profile) => profile
                    .credentials
                    .first()
                    .map(|c| [(c.name.clone(), credential)].into())
                    .unwrap_or_default(),
                None => [(secret_key.into(), credential)].into(),
            },
            ..Default::default()
        })
    }

    pub(crate) async fn create_workspace(&self, want: &Row) -> Result<String, ObservationError> {
        let name = value(want, fields::NAME);
        let response = crate::creation::create(
            proto::CreateWorkspaceRequest {
                name: name.into(),
                labels: labels(want),
                ..Default::default()
            },
            self.retry_window,
            |status| remote_rejection(RejectableOperation::CreateWorkspace, status),
            |message| {
                let (mut client, request) = (self.client.raw_grpc(), self.request(message));
                async move { Ok(client.create_workspace(request).await?.into_inner()) }
            },
        )
        .await?;
        let row = base(response.workspace.and_then(|w| w.metadata), name, false)?;
        verify_identity(want, &row)?;
        Ok(row[fields::ID].clone())
    }

    pub(crate) async fn create_provider(&self, want: &Row) -> Result<String, ObservationError> {
        let name = value(want, fields::NAME);
        let workspace = value(want, fields::WORKSPACE);
        let response = crate::creation::create(
            proto::CreateProviderRequest {
                provider: Some(self.provider(want).await?),
                workspace_scope: Some(proto::workspace_selector(workspace)),
                ..Default::default()
            },
            self.retry_window,
            remote_error,
            |message| {
                let (mut client, request) = (self.client.raw_grpc(), self.request(message));
                async move { Ok(client.create_provider(request).await?.into_inner()) }
            },
        )
        .await?;
        let row = base(response.provider.and_then(|p| p.metadata), name, false)?;
        verify_identity(want, &row)?;
        Ok(row[fields::ID].clone())
    }

    pub(crate) async fn create_sandbox(&self, want: &Row) -> Result<String, ObservationError> {
        let name = value(want, fields::NAME);
        let grants = self.sandbox_cluster_grants(want).await?;
        let response = crate::creation::create(
            create_sandbox_request(want, &grants)?,
            self.retry_window,
            |status| remote_rejection(RejectableOperation::CreateSandbox, status),
            |message| {
                let (mut client, request) = (self.client.raw_grpc(), self.request(message));
                async move { Ok(client.create_sandbox(request).await?.into_inner()) }
            },
        )
        .await?;
        let row = base(response.sandbox.and_then(|s| s.metadata), name, false)?;
        verify_identity(want, &row)?;
        Ok(row[fields::ID].clone())
    }

    pub(crate) async fn service(
        &self,
        workspace: &str,
        sandbox: &Row,
        name: &str,
    ) -> Result<Option<crate::services::Endpoint>, ObservationError> {
        authoritative(
            self.client
                .raw_grpc()
                .get_service(self.request(proto::GetServiceRequest {
                    workspace_scope: Some(proto::workspace_selector(workspace)),
                    sandbox: value(sandbox, fields::NAME).into(),
                    name: name.into(),
                }))
                .await,
        )?
        .map(|response| crate::services::endpoint(response, workspace, sandbox))
        .transpose()
    }

    /// Expose a service of the bound sandbox, or update its endpoint in place,
    /// as `openshell service expose` does.
    pub(crate) async fn expose_service(
        &self,
        workspace: &str,
        sandbox: &Row,
        exposure: &crate::services::Exposure,
    ) -> Result<(), ObservationError> {
        let response = self
            .client
            .raw_grpc()
            .expose_service(self.request(proto::ExposeServiceRequest {
                workspace_scope: Some(proto::workspace_selector(workspace)),
                sandbox: value(sandbox, fields::NAME).into(),
                name: exposure.name.clone(),
                target_port: exposure.target_port,
                domain: true,
                authorization_mode: exposure.requested_mode() as i32,
                ..Default::default()
            }))
            .await
            .map_err(|error| remote_rejection(RejectableOperation::ExposeService, &error))?
            .into_inner();
        // The endpoint must belong to the bound sandbox.
        crate::services::endpoint(response, workspace, sandbox).map(drop)
    }

    /// Delete one of the bound sandbox's service endpoints, as `openshell
    /// service delete` does; one already gone is not an error.
    pub(crate) async fn delete_service(
        &self,
        workspace: &str,
        sandbox: &Row,
        name: &str,
    ) -> Result<(), ObservationError> {
        let outcome = self
            .client
            .raw_grpc()
            .delete_service(self.request(proto::DeleteServiceRequest {
                workspace_scope: Some(proto::workspace_selector(workspace)),
                sandbox: value(sandbox, fields::NAME).into(),
                name: name.into(),
                allow_missing: true,
                ..Default::default()
            }))
            .await
            .map_err(|error| remote_error(&error))?
            .into_inner()
            .outcome;
        // An unspecified outcome doesn't establish that the endpoint is gone.
        match proto::DeletionOutcome::try_from(outcome) {
            Ok(proto::DeletionOutcome::Completed | proto::DeletionOutcome::AlreadyAbsent) => Ok(()),
            _ => Err(ObservationError::Incomplete),
        }
    }

    pub(crate) async fn update_provider(
        &self,
        want: &Row,
        live: &Row,
    ) -> Result<(), ObservationError> {
        let name = value(want, fields::NAME);
        let workspace = value(want, fields::WORKSPACE);
        if value(live, fields::CREDENTIAL_SOURCE) != value(want, fields::CREDENTIAL_SOURCE)
            || value(live, "provider_type") != value(want, "provider_type")
        {
            return Err(ObservationError::BindingMismatch);
        }
        // The resource asks to register the credential when its variable or
        // that variable's value changes. The registration's label doesn't
        // follow the variable: OpenShell keeps a provider's labels when it
        // updates the provider.
        if value(want, crate::credential::REGISTER) == "true"
            || value(live, inference_fields::ENDPOINT) != value(want, inference_fields::ENDPOINT)
        {
            // This direct read supplies the version used for the conditional write.
            let current = self
                .client
                .raw_grpc()
                .get_provider(self.request(proto::GetProviderRequest {
                    name: name.into(),
                    workspace_scope: Some(proto::workspace_selector(workspace)),
                }))
                .await
                .map_err(|error| remote_error(&error))?
                .into_inner()
                .provider
                .ok_or(ObservationError::Incomplete)?;
            let meta = current.metadata.ok_or(ObservationError::Incomplete)?;
            verify_identity(want, &base(Some(meta.clone()), name, false)?)?;
            if meta.resource_version == 0 {
                return Err(ObservationError::Incomplete);
            }
            let mut provider = self.provider(want).await?;
            let mut metadata = provider
                .metadata
                .take()
                .ok_or(ObservationError::Incomplete)?;
            metadata.id = meta.id;
            metadata.resource_version = meta.resource_version;
            provider.metadata = Some(metadata);
            self.client
                .raw_grpc()
                .update_provider(self.request(proto::UpdateProviderRequest {
                    provider: Some(provider),
                    workspace_scope: Some(proto::workspace_selector(workspace)),
                    ..Default::default()
                }))
                .await
                .map_err(|error| remote_error(&error))?;
        }
        Ok(())
    }

    /// Update the bound sandbox's configuration without a policy. A gateway
    /// whose admission interceptor governs the sandbox's policy, as APF does,
    /// fills it with the policy it issues.
    pub(crate) async fn reissue_policy(&self, want: &Row) -> Result<(), ObservationError> {
        self.client
            .raw_grpc()
            .update_config(self.request(proto::UpdateConfigRequest {
                sandbox: value(want, fields::NAME).into(),
                workspace_scope: Some(proto::workspace_selector(value(want, fields::WORKSPACE))),
                ..Default::default()
            }))
            .await
            .map_err(|error| remote_error(&error))?;
        Ok(())
    }

    /// A sandbox's latest policy revision, with its policy; none before it
    /// has one.
    pub(crate) async fn policy_status(
        &self,
        workspace: &str,
        sandbox: &str,
    ) -> Result<Option<proto::GetSandboxPolicyStatusResponse>, ObservationError> {
        authoritative(
            self.client
                .raw_grpc()
                .get_sandbox_policy_status(self.request(proto::GetSandboxPolicyStatusRequest {
                    sandbox: sandbox.into(),
                    workspace_scope: Some(proto::workspace_selector(workspace)),
                    ..Default::default()
                }))
                .await,
        )
    }

    /// Change the bound sandbox's network rules and middleware bindings to
    /// `want`'s, keeping the settings it started with, as `openshell policy
    /// set` does. The new revision keeps the filesystem paths of the policy
    /// the sandbox holds now, so it keeps those OpenShell added when it
    /// started. Returns that policy.
    pub(crate) async fn update_policy(
        &self,
        want: &Row,
    ) -> Result<proto::SandboxPolicy, ObservationError> {
        let grants = self.sandbox_cluster_grants(want).await?;
        let declared = network::granted_row_policy(want, &grants)?;
        let current = self
            .policy_status(value(want, fields::WORKSPACE), value(want, fields::NAME))
            .await?
            .and_then(|status| status.revision)
            .and_then(|revision| revision.policy)
            .ok_or(ObservationError::Incomplete)?;
        self.set_policy(want, network::updated_policy(&current, declared)?)
            .await?;
        Ok(current)
    }

    /// Make `policy` the bound sandbox's policy, as `openshell policy set`
    /// does, and record `row`'s policy input with the new revision.
    pub(crate) async fn set_policy(
        &self,
        row: &Row,
        policy: proto::SandboxPolicy,
    ) -> Result<(), ObservationError> {
        let input = value(row, sandbox::POLICY_JSON);
        let response = self
            .client
            .raw_grpc()
            .update_config(self.request(proto::UpdateConfigRequest {
                sandbox: value(row, fields::NAME).into(),
                workspace_scope: Some(proto::workspace_selector(value(row, fields::WORKSPACE))),
                policy: Some(policy),
                annotations: [(agent::POLICY.into(), input.into())].into(),
                ..Default::default()
            }))
            .await
            .map_err(|error| remote_rejection(RejectableOperation::UpdateConfig, &error))?
            .into_inner();
        // The sandbox records the policy input with its policy.
        if response.annotations.get(agent::POLICY).map(String::as_str) != Some(input) {
            return Err(ObservationError::Incomplete);
        }
        Ok(())
    }

    pub(crate) async fn delete_bound_sandbox(&self, want: &Row) -> Result<(), ObservationError> {
        let name = value(want, fields::NAME);
        let workspace = value(want, fields::WORKSPACE);
        let client = self.client.workspace(workspace);
        let sandbox = match client.get_sandbox(name).await {
            Ok(sandbox) => sandbox,
            Err(openshell_sdk::SdkError::NotFound { .. }) => return Ok(()),
            Err(error) => return Err(sdk_error(error)),
        };
        if sandbox.id != want[fields::ID]
            || sandbox.name != name
            || sandbox.workspace != workspace
            || [(fields::OWNER, OWNER), (fields::GENERATION, GENERATION)]
                .iter()
                .any(|(field, label)| {
                    value(want, field).is_empty()
                        || sandbox.labels.get(*label).map(String::as_str)
                            != Some(value(want, field))
                })
        {
            return Err(ObservationError::BindingMismatch);
        }
        // The channel allows 90 seconds for the gateway's graceful stop.
        // No refresher is configured, so SDK mutations are never retried.
        match client.delete_sandbox(name, Default::default()).await {
            Ok(_) | Err(openshell_sdk::SdkError::NotFound { .. }) => {}
            Err(error) => return Err(sdk_error(error)),
        }
        // Require confirmed absence. A same-name replacement must not be
        // mistaken for successful cleanup of the retained binding.
        client
            .wait_deleted(name, Duration::from_secs(300), None)
            .await
            .map_err(sdk_error)
    }

    pub(crate) async fn delete(
        &self,
        kind: &str,
        workspace: &str,
        name: &str,
    ) -> Result<(), ObservationError> {
        let result = match kind {
            "provider_profile" => self
                .client
                .raw_grpc()
                .delete_provider_profile(self.request(proto::DeleteProviderProfileRequest {
                    allow_missing: false,
                    id: name.into(),
                    workspace_scope: Some(proto::workspace_selector(workspace)),
                    ..Default::default()
                }))
                .await
                .map(|_| ()),
            "workspace" => self
                .client
                .raw_grpc()
                .delete_workspace(self.request(proto::DeleteWorkspaceRequest {
                    allow_missing: false,
                    name: name.into(),
                    ..Default::default()
                }))
                .await
                .map(|_| ()),
            "provider" => self
                .client
                .raw_grpc()
                .delete_provider(self.request(proto::DeleteProviderRequest {
                    allow_missing: false,
                    name: name.into(),
                    workspace_scope: Some(proto::workspace_selector(workspace)),
                    ..Default::default()
                }))
                .await
                .map(|_| ()),
            _ => return Err(ObservationError::Query),
        };
        if let Err(status) = result
            && status.code() != tonic::Code::NotFound
        {
            let operation = match kind {
                "provider_profile" => RejectableOperation::DeleteProviderProfile,
                "workspace" => RejectableOperation::DeleteWorkspace,
                _ => RejectableOperation::DeleteProvider,
            };
            return Err(remote_rejection(operation, &status));
        }
        Ok(())
    }
}

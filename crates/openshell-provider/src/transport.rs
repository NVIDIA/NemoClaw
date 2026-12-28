// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use async_trait::async_trait;
use nemoclaw_backend::Error;
use nemoclaw_openshell::GatewayCapabilities;
use openshell_sdk::OpenShellClient;
use std::{sync::Arc, time::Duration};
use tonic::Request;

/// Largest sandbox command output the client accepts.
pub const RESPONSE_LIMIT: usize = 4 * 1024 * 1024;

#[derive(Clone)]
pub struct OpenShell {
    pub(super) gateway: Arc<dyn OpenShellGateway>,
}

#[derive(Clone)]
pub(super) struct ConnectedOpenShellGateway {
    pub(super) client: Arc<OpenShellClient>,
    pub(super) secrets: Arc<dyn Secrets>,
    pub(super) services: Arc<dyn Services>,
    /// How long a create whose outcome is unknown is sent again.
    pub(super) retry_window: Duration,
}

/// Whether a sandbox has finished starting.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SandboxPhase {
    Pending,
    Ready,
}

/// The identity the gateway acknowledged and, for a registration, the
/// digest of the credential in the request. OpenShell never returns its value.
pub(super) struct Created {
    pub id: String,
    pub credential_digest: Option<String>,
}

#[async_trait]
/// Domain operations required by reconciliation.
///
/// The connected implementation keeps SDK and raw gRPC selection, wire types,
/// deadlines, and transport errors behind this boundary.
pub(super) trait OpenShellGateway: Send + Sync {
    async fn observe(
        &self,
        kind: &str,
        workspace: &str,
        name: &str,
        removing: bool,
    ) -> Result<Option<Row>, ObservationError>;
    async fn create(&self, kind: &str, want: &Row) -> Result<Created, ObservationError>;
    /// If this update registered a credential, return the digest of the value sent.
    async fn update_provider(
        &self,
        want: &Row,
        live: &Row,
    ) -> Result<Option<String>, ObservationError>;
    async fn delete_bound_sandbox(&self, want: &Row) -> Result<(), ObservationError>;
    /// Stop the bound sandbox, which leaves a stopped one as it is, then start
    /// it again, as `openshell sandbox stop` and `start` do.
    async fn restart_bound_sandbox(&self, want: &Row) -> Result<(), ObservationError>;
    /// Ask OpenShell to update the bound sandbox's configuration without a
    /// policy, so its policy authority issues the policy again.
    async fn reissue_policy(&self, want: &Row) -> Result<(), ObservationError>;
    /// Change the bound sandbox's network rules to `want`'s, keeping the
    /// settings it started with; returns the policy it held before.
    async fn update_policy(&self, want: &Row) -> Result<proto::SandboxPolicy, ObservationError>;
    /// Make `policy` the bound sandbox's policy, recording `row`'s policy input.
    async fn set_policy(
        &self,
        row: &Row,
        policy: proto::SandboxPolicy,
    ) -> Result<(), ObservationError>;
    /// One service endpoint of the bound sandbox, verified to belong to it.
    async fn service(
        &self,
        workspace: &str,
        sandbox: &Row,
        name: &str,
    ) -> Result<Option<crate::services::Endpoint>, ObservationError>;
    /// Expose a service of the bound sandbox, or update its endpoint in place.
    async fn expose_service(
        &self,
        workspace: &str,
        sandbox: &Row,
        exposure: &crate::services::Exposure,
    ) -> Result<(), ObservationError>;
    /// Delete one of the bound sandbox's service endpoints, if it has it.
    async fn delete_service(
        &self,
        workspace: &str,
        sandbox: &Row,
        name: &str,
    ) -> Result<(), ObservationError>;
    async fn delete(&self, kind: &str, workspace: &str, name: &str)
    -> Result<(), ObservationError>;
    async fn gateway_capabilities(&self) -> Result<GatewayCapabilities, ObservationError>;
    async fn sandbox_phase(
        &self,
        binding: &Row,
        check_configuration: bool,
    ) -> Result<SandboxPhase, Error>;
    async fn exec(
        &self,
        binding: &Row,
        command: Vec<String>,
        environment: Row,
        seconds: u32,
        stdin: Vec<u8>,
    ) -> Result<(i32, Vec<u8>), Error>;
}

impl OpenShell {
    /// Configure a lazy channel without network mutation or automatic RPC retry.
    /// Secret references are resolved locally; raw credentials never enter rows.
    pub fn connect(
        connection: &nemoclaw_openshell::Connection,
        secrets: Arc<dyn Secrets>,
    ) -> Result<Self, ObservationError> {
        Self::connect_with_services(connection, secrets, Arc::new(DockerServices))
    }

    /// Connect with the deployment's managed service identity checks.
    pub fn connect_with_services(
        connection: &nemoclaw_openshell::Connection,
        secrets: Arc<dyn Secrets>,
        services: Arc<dyn Services>,
    ) -> Result<Self, ObservationError> {
        Self::connect_with_credentials(connection, secrets.as_ref(), secrets.clone(), services)
    }

    /// Connect with `credentials` resolving the connection's own references,
    /// and `secrets` resolving those of the objects it reconciles.
    pub(crate) fn connect_with_credentials(
        connection: &nemoclaw_openshell::Connection,
        credentials: &dyn Secrets,
        secrets: Arc<dyn Secrets>,
        services: Arc<dyn Services>,
    ) -> Result<Self, ObservationError> {
        Ok(Self {
            gateway: Arc::new(ConnectedOpenShellGateway::connect(
                connection,
                credentials,
                secrets,
                services,
            )?),
        })
    }

    #[cfg(test)]
    pub(super) fn with_gateway(gateway: Arc<dyn OpenShellGateway>) -> Self {
        Self { gateway }
    }

    pub async fn observe(
        &self,
        kind: &str,
        workspace: &str,
        name: &str,
        removing: bool,
    ) -> Result<Option<Row>, ObservationError> {
        if name.is_empty()
            || ((kind == "workspace") != workspace.is_empty())
            || name.contains('\0')
            || workspace.contains('\0')
        {
            return Err(ObservationError::Query);
        }
        self.gateway.observe(kind, workspace, name, removing).await
    }
}

impl OpenShell {
    pub async fn exec_bound(
        &self,
        binding: &Row,
        command: Vec<String>,
        environment: Row,
        seconds: u32,
    ) -> Result<(i32, Vec<u8>), Error> {
        self.exec_input(binding, command, environment, seconds, Vec::new())
            .await
    }
    /// Run one command in the bound sandbox with `stdin`, returning its exit
    /// code and bounded output.
    pub async fn exec_input(
        &self,
        binding: &Row,
        command: Vec<String>,
        environment: Row,
        seconds: u32,
        stdin: Vec<u8>,
    ) -> Result<(i32, Vec<u8>), Error> {
        tokio::time::timeout(
            Duration::from_secs(u64::from(seconds)),
            self.gateway
                .exec(binding, command, environment, seconds, stdin),
        )
        .await
        .map_err(|_| Error::Conflict("sandbox exec timed out; invocation may have had effects"))?
    }
    /// The bound sandbox's phase; `ready` requires its runtime to report readiness.
    pub async fn sandbox_phase(&self, binding: &Row, ready: bool) -> Result<SandboxPhase, Error> {
        self.gateway.sandbox_phase(binding, ready).await
    }
}

impl ConnectedOpenShellGateway {
    /// `credentials` resolves the connection's own references, and `secrets`
    /// those of the objects this client reconciles.
    pub(crate) fn connect(
        connection: &nemoclaw_openshell::Connection,
        credentials: &dyn Secrets,
        secrets: Arc<dyn Secrets>,
        services: Arc<dyn Services>,
    ) -> Result<Self, ObservationError> {
        Ok(Self {
            client: Arc::new(nemoclaw_openshell::client(connection, credentials)?),
            secrets,
            services,
            retry_window: crate::creation::RETRY_WINDOW,
        })
    }
    pub(super) fn request<T>(&self, value: T) -> Request<T> {
        nemoclaw_openshell::request(value)
    }
    async fn workspace(&self, name: &str, removing: bool) -> Result<Option<Row>, ObservationError> {
        let response = authoritative(
            self.client
                .raw_grpc()
                .get_workspace(self.request(proto::GetWorkspaceRequest { name: name.into() }))
                .await,
        )?;
        response
            .map(|response| workspace_row(response, name, removing))
            .transpose()
    }
    async fn observe(
        &self,
        kind: &str,
        workspace: &str,
        name: &str,
        removing: bool,
    ) -> Result<Option<Row>, ObservationError> {
        let row = match kind {
            "workspace" => return self.workspace(name, removing).await,
            "provider_profile" => self.observe_profile(workspace, name, removing).await?,
            crate::composite::APF_PROFILE => self.observe_apf_profile(workspace, name).await?,
            "provider" => {
                let response = authoritative(
                    self.client
                        .raw_grpc()
                        .get_provider(self.request(proto::GetProviderRequest {
                            name: name.into(),
                            workspace_scope: Some(proto::workspace_selector(workspace)),
                        }))
                        .await,
                )?;
                response
                    .map(|response| provider_row(response, name, removing, self.services.as_ref()))
                    .transpose()?
            }
            "sandbox" => {
                let Some(response) = authoritative(
                    self.client
                        .raw_grpc()
                        .get_sandbox(self.request(proto::GetSandboxRequest {
                            name: name.into(),
                            workspace_scope: Some(proto::workspace_selector(workspace)),
                        }))
                        .await,
                )?
                else {
                    return Ok(None);
                };
                // The policy the sandbox holds now: its latest revision, or
                // the one it was created with until it has one. Teardown
                // reads neither.
                let (status, current) = if removing {
                    (None, None)
                } else {
                    let status = self.policy_status(workspace, name).await?;
                    let current = status
                        .as_ref()
                        .and_then(|status| status.revision.as_ref()?.policy.clone())
                        .or_else(|| response.sandbox.as_ref()?.spec.as_ref()?.policy.clone());
                    (status, current)
                };
                let (mut row, ready, grants) = checked_sandbox_row_with(
                    response,
                    workspace,
                    name,
                    removing,
                    current.as_ref(),
                    |row| async move { self.sandbox_cluster_grants(&row).await },
                )
                .await?;
                if ready && !removing {
                    let expected = if row.get(crate::POLICY_AUTHORITY).is_some_and(|a| a == "apf") {
                        None
                    } else {
                        Some(policy_json(&network::granted_row_policy(&row, &grants)?)?)
                    };
                    let hash = active_policy(status.unwrap_or_default(), expected.as_deref())?;
                    row.insert(crate::POLICY_HASH.into(), hash);
                }
                Some(row)
            }
            _ => return Err(ObservationError::Query),
        };
        Ok(row.map(|mut row| {
            row.insert("workspace".into(), workspace.into());
            row
        }))
    }
}

#[async_trait]
impl OpenShellGateway for ConnectedOpenShellGateway {
    async fn observe(
        &self,
        kind: &str,
        workspace: &str,
        name: &str,
        removing: bool,
    ) -> Result<Option<Row>, ObservationError> {
        ConnectedOpenShellGateway::observe(self, kind, workspace, name, removing).await
    }

    async fn create(&self, kind: &str, want: &Row) -> Result<Created, ObservationError> {
        let id = match kind {
            "workspace" => self.create_workspace(want).await,
            "provider" => return self.create_provider(want).await,
            "provider_profile" => self.create_profile(want).await,
            "sandbox" => self.create_sandbox(want).await,
            _ => Err(ObservationError::Query),
        }?;
        Ok(Created {
            id,
            credential_digest: None,
        })
    }

    async fn update_provider(
        &self,
        want: &Row,
        live: &Row,
    ) -> Result<Option<String>, ObservationError> {
        ConnectedOpenShellGateway::update_provider(self, want, live).await
    }

    async fn delete_bound_sandbox(&self, want: &Row) -> Result<(), ObservationError> {
        ConnectedOpenShellGateway::delete_bound_sandbox(self, want).await
    }

    async fn restart_bound_sandbox(&self, want: &Row) -> Result<(), ObservationError> {
        ConnectedOpenShellGateway::restart_bound_sandbox(self, want).await
    }

    async fn reissue_policy(&self, want: &Row) -> Result<(), ObservationError> {
        ConnectedOpenShellGateway::reissue_policy(self, want).await
    }

    async fn update_policy(&self, want: &Row) -> Result<proto::SandboxPolicy, ObservationError> {
        ConnectedOpenShellGateway::update_policy(self, want).await
    }

    async fn set_policy(
        &self,
        row: &Row,
        policy: proto::SandboxPolicy,
    ) -> Result<(), ObservationError> {
        ConnectedOpenShellGateway::set_policy(self, row, policy).await
    }

    async fn service(
        &self,
        workspace: &str,
        sandbox: &Row,
        name: &str,
    ) -> Result<Option<crate::services::Endpoint>, ObservationError> {
        ConnectedOpenShellGateway::service(self, workspace, sandbox, name).await
    }

    async fn expose_service(
        &self,
        workspace: &str,
        sandbox: &Row,
        exposure: &crate::services::Exposure,
    ) -> Result<(), ObservationError> {
        ConnectedOpenShellGateway::expose_service(self, workspace, sandbox, exposure).await
    }

    async fn delete_service(
        &self,
        workspace: &str,
        sandbox: &Row,
        name: &str,
    ) -> Result<(), ObservationError> {
        ConnectedOpenShellGateway::delete_service(self, workspace, sandbox, name).await
    }

    async fn delete(
        &self,
        kind: &str,
        workspace: &str,
        name: &str,
    ) -> Result<(), ObservationError> {
        ConnectedOpenShellGateway::delete(self, kind, workspace, name).await
    }

    async fn gateway_capabilities(&self) -> Result<GatewayCapabilities, ObservationError> {
        ConnectedOpenShellGateway::gateway_capabilities(self).await
    }

    async fn sandbox_phase(
        &self,
        binding: &Row,
        check_configuration: bool,
    ) -> Result<SandboxPhase, Error> {
        ConnectedOpenShellGateway::sandbox_phase(self, binding, check_configuration).await
    }

    async fn exec(
        &self,
        binding: &Row,
        command: Vec<String>,
        environment: Row,
        seconds: u32,
        stdin: Vec<u8>,
    ) -> Result<(i32, Vec<u8>), Error> {
        ConnectedOpenShellGateway::exec(self, binding, command, environment, seconds, stdin).await
    }
}

fn row_value<'a>(row: &'a Row, key: &str) -> &'a str {
    row.get(key).map(String::as_str).unwrap_or("")
}

pub(super) fn decode_sandbox_phase(
    status: proto::SandboxStatus,
    check_configuration: bool,
) -> Result<SandboxPhase, Error> {
    if check_configuration
        && let Some(admission) = &status.configuration_admission
        && admission.state == proto::ConfigurationAdmissionState::Rejected as i32
    {
        // The pinned gateway replaces runtime parser text with public admission
        // diagnostics. Keep only its fixed vocabulary; never echo unknown text,
        // policy load_error, credentials, or supervisor instance identifiers.
        let reason = match admission.error.as_str() {
            "Effective configuration could not be activated; replace the policy or repair attached providers" => {
                "Effective configuration could not be activated; replace the policy or repair attached providers"
            }
            "Effective provider configuration is invalid; repair credential bindings, attached providers, or their policy layers" => {
                "Effective provider configuration is invalid; repair credential bindings, attached providers, or their policy layers"
            }
            "Effective middleware configuration is invalid; repair the policy middleware bindings or registered services" => {
                "Effective middleware configuration is invalid; repair the policy middleware bindings or registered services"
            }
            "Stored policy structure or safety validation failed; submit a complete valid replacement policy" => {
                "Stored policy structure or safety validation failed; submit a complete valid replacement policy"
            }
            _ => "inspect the sandbox configuration; repair its policy or attached providers",
        };
        return Err(ObservationError::SandboxConfigurationRejected { reason }.into());
    }
    if let Ok(
        phase @ (proto::SandboxPhase::Error
        | proto::SandboxPhase::Deleting
        | proto::SandboxPhase::Stopped
        | proto::SandboxPhase::Completed),
    ) = proto::SandboxPhase::try_from(status.phase)
    {
        return Err(Error::SandboxStartup {
            phase: phase.as_str_name(),
            // OpenShell's reason code passes through as it reports it. The
            // condition's message stays private: it can contain credentials,
            // so text that isn't shaped like a reason code doesn't cross.
            reason: status
                .conditions
                .iter()
                .find(|condition| condition.r#type == "Ready" && condition.status == "False")
                .map(|condition| condition.reason.as_str())
                .filter(|reason| {
                    (1..=64).contains(&reason.len())
                        && reason.bytes().all(|byte| byte.is_ascii_alphanumeric())
                })
                .unwrap_or("unknown")
                .to_owned(),
            exit_code: status
                .exit_code
                .map_or_else(|| "unknown".into(), |code| code.to_string()),
        });
    }
    Ok(if status.phase == proto::SandboxPhase::Ready as i32 {
        SandboxPhase::Ready
    } else {
        SandboxPhase::Pending
    })
}

impl ConnectedOpenShellGateway {
    async fn bound_sandbox(&self, binding: &Row) -> Result<proto::Sandbox, Error> {
        let sandbox = self
            .client
            .raw_grpc()
            .get_sandbox(self.request(proto::GetSandboxRequest {
                name: row_value(binding, "name").into(),
                workspace_scope: Some(proto::workspace_selector(row_value(binding, "workspace"))),
            }))
            .await
            .map_err(|error| remote_error(&error))?
            .into_inner()
            .sandbox
            .ok_or(ObservationError::Incomplete)?;
        verify_identity(
            binding,
            &base(sandbox.metadata.clone(), row_value(binding, "name"), false)?,
        )?;
        // Its identity and launch, not its policy, which observations check.
        let (observed, _, _) = sandbox_row(
            proto::SandboxResponse {
                sandbox: Some(sandbox.clone()),
                ..Default::default()
            },
            row_value(binding, "name"),
            false,
            None,
        )?;
        if binding.get("launch_json") != observed.get("launch_json") {
            return Err(ObservationError::BindingMismatch.into());
        }
        Ok(sandbox)
    }

    async fn sandbox_phase(
        &self,
        binding: &Row,
        check_configuration: bool,
    ) -> Result<SandboxPhase, Error> {
        decode_sandbox_phase(
            self.bound_sandbox(binding)
                .await?
                .status
                .ok_or(ObservationError::Incomplete)?,
            check_configuration,
        )
    }

    async fn exec(
        &self,
        binding: &Row,
        command: Vec<String>,
        environment: Row,
        seconds: u32,
        stdin: Vec<u8>,
    ) -> Result<(i32, Vec<u8>), Error> {
        // Exec is name-addressed upstream; verify the retained identity immediately
        // before sending and never retry an ambiguous invocation.
        let sandbox = self.bound_sandbox(binding).await?;
        let mut request = self.request(proto::ExecSandboxRequest {
            sandbox: sandbox.metadata.ok_or(ObservationError::Incomplete)?.name,
            workspace_scope: Some(proto::workspace_selector(row_value(binding, "workspace"))),
            command,
            stdin,
            no_login_shell: true,
            environment: environment.into_iter().collect(),
            execution_timeout: Some(
                openshell_core::time::duration_from_std(Duration::from_secs(u64::from(seconds)))
                    .expect("u32 seconds fit protobuf duration"),
            ),
            ..Default::default()
        });
        request.set_timeout(Duration::from_secs(u64::from(seconds)));
        let mut stream = self
            .client
            .raw_grpc()
            .exec_sandbox(request)
            .await
            .map_err(|error| remote_error(&error))?
            .into_inner();
        let mut output = Vec::new();
        let mut exit = None;
        while let Some(event) = stream
            .message()
            .await
            .map_err(|error| remote_error(&error))?
        {
            if exit.is_some() {
                return Err(ObservationError::Incomplete.into());
            }
            match event.payload.ok_or(ObservationError::Incomplete)? {
                proto::exec_sandbox_event::Payload::Stdout(chunk) => {
                    if output.len() + chunk.data.len() > RESPONSE_LIMIT {
                        return Err(Error::Conflict("sandbox exec output exceeds limit"));
                    }
                    output.extend(chunk.data);
                }
                proto::exec_sandbox_event::Payload::Stderr(_) => {}
                proto::exec_sandbox_event::Payload::Exit(result) => exit = Some(result.exit_code),
            }
        }
        Ok((exit.ok_or(ObservationError::Incomplete)?, output))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use nemoclaw_backend::{Backend, Error};
    use nemoclaw_openshell::GatewayCapabilities;
    use std::sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
    };

    struct FixtureGateway {
        observations: AtomicUsize,
        creations: AtomicUsize,
        observed: Mutex<Option<Row>>,
    }

    #[async_trait]
    impl OpenShellGateway for FixtureGateway {
        async fn observe(
            &self,
            _kind: &str,
            _workspace: &str,
            _name: &str,
            _removing: bool,
        ) -> Result<Option<Row>, ObservationError> {
            self.observations.fetch_add(1, Ordering::Relaxed);
            Ok(self.observed.lock().unwrap().clone())
        }

        async fn create(&self, _kind: &str, want: &Row) -> Result<Created, ObservationError> {
            self.creations.fetch_add(1, Ordering::Relaxed);
            let mut row = want.clone();
            row.insert("id".into(), "physical".into());
            *self.observed.lock().unwrap() = Some(row);
            Ok(Created {
                id: "physical".into(),
                credential_digest: None,
            })
        }

        async fn update_provider(
            &self,
            _want: &Row,
            _live: &Row,
        ) -> Result<Option<String>, ObservationError> {
            unreachable!()
        }

        async fn delete_bound_sandbox(&self, _want: &Row) -> Result<(), ObservationError> {
            unreachable!()
        }

        async fn restart_bound_sandbox(&self, _want: &Row) -> Result<(), ObservationError> {
            unreachable!()
        }

        async fn reissue_policy(&self, _want: &Row) -> Result<(), ObservationError> {
            unreachable!()
        }

        async fn update_policy(
            &self,
            _want: &Row,
        ) -> Result<proto::SandboxPolicy, ObservationError> {
            unreachable!()
        }

        async fn set_policy(
            &self,
            _row: &Row,
            _policy: proto::SandboxPolicy,
        ) -> Result<(), ObservationError> {
            unreachable!()
        }

        async fn service(
            &self,
            _workspace: &str,
            _sandbox: &Row,
            _name: &str,
        ) -> Result<Option<crate::services::Endpoint>, ObservationError> {
            Ok(None)
        }

        async fn expose_service(
            &self,
            _workspace: &str,
            _sandbox: &Row,
            _exposure: &crate::services::Exposure,
        ) -> Result<(), ObservationError> {
            unreachable!()
        }

        async fn delete_service(
            &self,
            _workspace: &str,
            _sandbox: &Row,
            _name: &str,
        ) -> Result<(), ObservationError> {
            unreachable!()
        }

        async fn delete(
            &self,
            _kind: &str,
            _workspace: &str,
            _name: &str,
        ) -> Result<(), ObservationError> {
            unreachable!()
        }

        async fn gateway_capabilities(&self) -> Result<GatewayCapabilities, ObservationError> {
            unreachable!()
        }

        async fn sandbox_phase(
            &self,
            _binding: &Row,
            _check_configuration: bool,
        ) -> Result<SandboxPhase, Error> {
            unreachable!()
        }

        async fn exec(
            &self,
            _binding: &Row,
            _command: Vec<String>,
            _environment: Row,
            _seconds: u32,
            _stdin: Vec<u8>,
        ) -> Result<(i32, Vec<u8>), Error> {
            unreachable!()
        }
    }

    #[tokio::test]
    async fn reconciliation_observes_through_the_gateway_boundary() {
        let gateway = Arc::new(FixtureGateway {
            observations: AtomicUsize::new(0),
            creations: AtomicUsize::new(0),
            observed: Mutex::new(Some([("name".into(), "fixture".into())].into())),
        });
        let openshell = OpenShell::with_gateway(gateway.clone());

        let observed = openshell
            .observe("workspace", "", "fixture", false)
            .await
            .unwrap()
            .unwrap();

        assert_eq!(observed["name"], "fixture");
        assert_eq!(gateway.observations.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn reconciliation_mutates_through_the_gateway_boundary() {
        let gateway = Arc::new(FixtureGateway {
            observations: AtomicUsize::new(0),
            creations: AtomicUsize::new(0),
            observed: Mutex::new(None),
        });
        let openshell = OpenShell::with_gateway(gateway.clone());
        let desired: Row = [
            ("name", "fixture"),
            ("owner", "deployment"),
            ("generation", "generation"),
        ]
        .into_iter()
        .map(|(key, value)| (key.into(), value.into()))
        .collect();

        let mutation = openshell.ensure("workspace", &desired).await;

        assert_eq!(mutation.error(), None);
        assert_eq!(mutation.state().unwrap()["id"], "physical");
        assert_eq!(gateway.creations.load(Ordering::Relaxed), 1);
        assert_eq!(gateway.observations.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn startup_failures_name_the_sandbox_and_explain_known_reasons_without_backend_text() {
        for (reason, guidance) in [
            (
                "IdentityResolutionFailed",
                "check policy.process.run_as_user and run_as_group",
            ),
            (
                "ControlSupervisorStartFailed",
                "check the sandbox policy and attached providers",
            ),
        ] {
            let failure = decode_sandbox_phase(
                proto::SandboxStatus {
                    phase: proto::SandboxPhase::Error as i32,
                    conditions: vec![proto::SandboxCondition {
                        r#type: "Ready".into(),
                        status: "False".into(),
                        reason: reason.into(),
                        message: "PRIVATE_SENTINEL".into(),
                        ..Default::default()
                    }],
                    ..Default::default()
                },
                false,
            )
            .unwrap_err();
            let direct = failure.to_string();
            let observation = failure.into_observation();
            assert_eq!(direct, observation.to_string());
            let message = nemoclaw_tofu::observation_message(observation, Some("coder"));
            for expected in ["sandbox/coder", reason, guidance, "resources retained"] {
                assert!(message.contains(expected), "{message}");
            }
            assert!(!message.contains("PRIVATE_SENTINEL"));
        }
    }

    #[test]
    fn terminal_sandbox_reports_known_failure_without_backend_text() {
        for (kind, status, reason, expected) in [
            (
                "Ready",
                "False",
                "ControlSupervisorExited",
                "ControlSupervisorExited",
            ),
            ("Ready", "False", "ContainerExited", "ContainerExited"),
            (
                "Ready",
                "False",
                "ControlSupervisorStartFailed",
                "ControlSupervisorStartFailed",
            ),
            (
                "Ready",
                "False",
                "IdentityResolutionFailed",
                "IdentityResolutionFailed",
            ),
            // OpenShell's reason codes pass through, including ones NemoClaw
            // doesn't explain; text that isn't a reason code doesn't.
            ("Ready", "False", "ImagePullBackOff", "ImagePullBackOff"),
            ("Ready", "False", "secret-sentinel", "unknown"),
            ("Ready", "False", "token abc123", "unknown"),
            ("Ready", "False", &"A".repeat(65), "unknown"),
            ("Ready", "True", "ControlSupervisorExited", "unknown"),
            ("Other", "False", "ControlSupervisorExited", "unknown"),
        ] {
            let error = decode_sandbox_phase(
                proto::SandboxStatus {
                    phase: proto::SandboxPhase::Error as i32,
                    conditions: vec![proto::SandboxCondition {
                        r#type: kind.into(),
                        status: status.into(),
                        reason: reason.into(),
                        message: "secret-sentinel".into(),
                        ..Default::default()
                    }],
                    ..Default::default()
                },
                false,
            )
            .unwrap_err()
            .into_observation()
            .to_string();
            assert!(error.contains(&format!("reason {expected}")), "{error}");
            assert!(error.contains("exit code unknown"));
            assert!(error.contains("resources retained"));
            assert!(!error.contains("secret-sentinel"));
        }
    }
}

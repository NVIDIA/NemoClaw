// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Exercise the pinned OpenShell request chain after network admission.
//! The sink holds middleware output in memory and never contacts the target.

use openshell_core::{
    host_pattern::HostSelector,
    proto::{
        HttpHeader, HttpRequestTarget, RequestContext, SandboxPolicy, SupervisorMiddlewareBinding,
        SupervisorMiddlewareBindingPolicy, SupervisorMiddlewareService,
    },
};
use openshell_supervisor_middleware::{
    ChainEntry, ChainRunner, DescribedChainEntry, HttpBodyInput, HttpBodyOutput,
    HttpRequestPreflightInput, MiddlewareRegistry, OnError, TransformedBodyPolicy,
    headers::{HeaderAuthority, apply_accumulated},
};
use std::{
    net::SocketAddr,
    time::{Duration, Instant},
};
use tokio::sync::mpsc;

#[derive(Clone)]
pub struct Request<'a> {
    pub target: HttpRequestTarget,
    /// Only headers visible to the pre-credential hook.
    pub headers: Vec<HttpHeader>,
    pub body: &'a [u8],
}

#[derive(Default)]
pub struct Trial {
    pub allowed: bool,
    pub reason: String,
    pub elapsed: Duration,
    /// A header-only release counts as started even with zero payload bytes.
    pub started: bool,
    pub headers: Vec<HttpHeader>,
    pub body: Vec<u8>,
    pub released_bytes: usize,
}

pub struct Driver {
    runner: ChainRunner,
    chain: Vec<DescribedChainEntry>,
    selector: HostSelector,
}

fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}

impl Driver {
    pub async fn from_example(endpoint: String, yaml: &str) -> Result<Self, String> {
        let example: serde_json::Value = serde_saphyr::from_str(yaml).map_err(error)?;
        let explicit = &example["spec"]["sandboxes"]["assistant"]["network"]["policy"]["explicit"];
        let policy =
            openshell_policy::parse_sandbox_policy(&explicit.to_string()).map_err(error)?;
        Self::connect(endpoint, &policy).await
    }

    pub async fn connect(endpoint: String, policy: &SandboxPolicy) -> Result<Self, String> {
        if !endpoint
            .strip_prefix("http://")
            .and_then(|s| s.parse::<SocketAddr>().ok())
            .is_some_and(|addr| addr.ip().is_loopback())
        {
            return Err("benchmark requires a loopback gRPC endpoint".into());
        }
        openshell_policy::validate_sandbox_policy(policy).map_err(|e| format!("{e:?}"))?;
        let [binding] = &policy.network_middlewares.iter().collect::<Vec<_>>()[..] else {
            return Err("expected one guard binding".into());
        };
        let (name, config) = *binding;
        let entry = ChainEntry::try_from((name.as_str(), config)).map_err(error)?;
        if !matches!(entry.on_error, OnError::FailClosed) {
            return Err("guard must fail closed".into());
        }
        let hosts = config.endpoints.as_ref().ok_or("missing host selector")?;
        let selector = HostSelector::new(&hosts.include, &hosts.exclude)?;
        let registration = SupervisorMiddlewareService {
            name: config.middleware.clone(),
            grpc_endpoint: endpoint,
            allow_insecure_transport: true,
            max_payload_bytes: 4 * 1024 * 1024,
            request_timeout: Some(
                openshell_core::time::duration_from_std(Duration::from_secs(30)).map_err(error)?,
            ),
            binding_policy: SupervisorMiddlewareBindingPolicy::Exact as i32,
            bindings: vec![SupervisorMiddlewareBinding::HttpRequestPreCredentials as i32],
            ..Default::default()
        };
        let registry = MiddlewareRegistry::connect_services(vec![], vec![registration])
            .await
            .map_err(error)?;
        registry
            .validate_policy_configs(policy)
            .await
            .map_err(error)?;
        registry
            .validate_http_hook_rules(policy)
            .await
            .map_err(error)?;
        let runner = ChainRunner::from_registry(registry);
        let chain = runner.describe_chain(&[entry]).await.map_err(error)?;
        if chain.len() != 1 || !chain[0].is_resolved() {
            return Err("guard request hook is not registered".into());
        }
        Ok(Self {
            runner,
            chain,
            selector,
        })
    }

    /// Both arms see the same admitted request. Registration and discovery are
    /// outside the timed region. The baseline runs an empty middleware chain.
    pub async fn run(&self, guarded: bool, request: Request<'_>) -> Result<Trial, String> {
        let start = Instant::now();
        if !self.selector.matches(&request.target.host) {
            return Err("destination outside guard selector".into());
        }
        let chain = if guarded { self.chain.clone() } else { vec![] };
        let input = HttpRequestPreflightInput {
            context: RequestContext {
                sandbox_id: "bench".into(),
                request_id: "trial".into(),
                ..Default::default()
            },
            target: request.target,
            headers: request.headers,
            declared_body_length: Some(request.body.len() as u64),
            connection_nominated_headers: vec![],
            credential_reference_headers: vec![],
            max_output_body_bytes: None,
        };
        let pre = self
            .runner
            .preflight_described_http_request(chain, input)
            .await
            .map_err(error)?;
        let mut trial = Trial {
            allowed: pre.allowed,
            reason: pre.reason,
            ..Default::default()
        };
        if let Some(pipeline) = pre.pipeline {
            let (input, rx) = mpsc::channel(2);
            let (tx, mut output) = mpsc::channel(2);
            let chunk = pipeline.input_unit_limit();
            let feed = async {
                for bytes in request.body.chunks(chunk) {
                    if input
                        .send(HttpBodyInput::Chunk(bytes.to_vec()))
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
                let _ = input.send(HttpBodyInput::End { trailers: vec![] }).await;
            };
            // Collect output independently of the final verdict. A late denial
            // must retain every byte the chain already released.
            let sink = async {
                while let Some(event) = output.recv().await {
                    match event {
                        HttpBodyOutput::Start {
                            header_mutations, ..
                        } => {
                            trial.started = true;
                            trial.headers = apply_accumulated(
                                HeaderAuthority::HookRequest,
                                &pre.headers,
                                &[],
                                &header_mutations,
                            )
                            .map_err(error)?;
                        }
                        HttpBodyOutput::Chunk(bytes) => trial.body.extend(bytes),
                        HttpBodyOutput::End { .. } => {}
                    }
                }
                Ok::<_, String>(())
            };
            let run =
                pipeline.run_with_body_policy(rx, tx, TransformedBodyPolicy::NotPolicyRelevant);
            let (finish, (), collected) = tokio::join!(run, feed, sink);
            collected?;
            if let Err(failure) = finish {
                trial.allowed = false;
                trial.reason = failure.reason;
            }
        } else if pre.allowed {
            trial.started = true;
            trial.headers = pre.headers;
            trial.body = request.body.to_vec();
        }
        trial.released_bytes = trial.body.len();
        trial.elapsed = start.elapsed();
        Ok(trial)
    }
}

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Operator-run, loopback-only OpenShell middleware for agent inference.

#[cfg(unix)]
mod approval;
#[cfg(test)]
mod benchmark;
mod decision;
mod hook;
#[cfg(unix)]
mod observer;
mod policy;

use clap::Parser;
use decision::Decision;
use openshell_core::{
    extension_protocol::{
        ExtensionFamily, extension_metadata, http_hooks_middleware_metadata,
        validate_gateway_metadata,
    },
    middleware::{
        HttpRequestHookResultStream, HttpResponseHookResultStream, WebSocketResponseStream,
    },
    proto::{
        HttpRequestEvaluation, HttpRequestHookEvent, HttpRequestResult, HttpResponseHookEvent,
        MiddlewareBinding, MiddlewareDescribeRequest, MiddlewareManifest,
        SupervisorMiddlewareOperation, SupervisorMiddlewarePhase, ValidateConfigRequest,
        ValidateConfigResponse, WebSocketSessionEvent,
        http_hooks_server::{HttpHooks, HttpHooksServer},
        supervisor_middleware_server::{SupervisorMiddleware, SupervisorMiddlewareServer},
    },
};
use tonic::{Request, Response, Status, Streaming, transport::Server};

const NAME: &str = "nemoclaw/telemetry-guard";
const LIMIT: u64 = 4 * 1024 * 1024;
// A 4 MiB body plus its protobuf envelope exceeds tonic's default.
const MESSAGE_LIMIT: usize = LIMIT as usize + 512 * 1024;

#[derive(Parser)]
struct Args {
    /// Local gRPC port behind the operator's authenticated TLS ingress.
    #[arg(long, default_value_t = 50052)]
    port: u16,
    /// Local Nemotron Decision /v1/systemone port.
    #[arg(long, default_value_t = 8000)]
    decision_port: u16,
    /// Use the older buffered EvaluateHttpRequest protocol for pre-HttpHooks peers.
    #[arg(long)]
    legacy_buffered: bool,
    /// Require a second allow on the text of each approved request.
    #[arg(long)]
    review_text: bool,
    /// Require a fresh operator approval over this private Unix socket after model approval.
    #[cfg(unix)]
    #[arg(long, value_name = "PATH")]
    approval_socket: Option<std::path::PathBuf>,
    /// Read one trusted task plan from stdin and inspect matching provider replies.
    #[cfg(unix)]
    #[arg(long, conflicts_with_all = ["legacy_buffered", "approval_socket"])]
    observe_provider: bool,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = Args::parse();
    let guard = Decision::new(args.decision_port)?.with_text_review(args.review_text);
    #[cfg(unix)]
    let guard = {
        let mut guard = guard;
        if args
            .approval_socket
            .as_ref()
            .is_some_and(|path| !path.is_absolute())
        {
            return Err("--approval-socket requires an absolute path".into());
        }
        guard.approval_socket = args.approval_socket;
        if args.observe_provider {
            guard.observer = Some(observer::Observer::read_plan(std::io::stdin().lock())?);
        }
        guard
    };
    router(guard, args.legacy_buffered)
        .serve(([127, 0, 0, 1], args.port).into())
        .await?;
    Ok(())
}

#[derive(Clone)]
struct Service {
    guard: Decision,
    legacy_buffered: bool,
}

fn router(guard: Decision, legacy_buffered: bool) -> tonic::transport::server::Router {
    Server::builder()
        .add_service(
            SupervisorMiddlewareServer::new(Service {
                guard: guard.clone(),
                legacy_buffered,
            })
            .max_decoding_message_size(MESSAGE_LIMIT)
            .max_encoding_message_size(MESSAGE_LIMIT),
        )
        .add_service(
            HttpHooksServer::new(guard)
                .max_decoding_message_size(MESSAGE_LIMIT)
                .max_encoding_message_size(MESSAGE_LIMIT),
        )
}

#[tonic::async_trait]
impl SupervisorMiddleware for Service {
    type EvaluateWebSocketSessionStream = WebSocketResponseStream;

    async fn describe(
        &self,
        request: Request<MiddlewareDescribeRequest>,
    ) -> Result<Response<MiddlewareManifest>, Status> {
        let family = ExtensionFamily::SupervisorMiddleware;
        let extension = if self.legacy_buffered {
            extension_metadata(family, NAME, openshell_core::VERSION, [])
        } else {
            http_hooks_middleware_metadata(NAME, openshell_core::VERSION)
        };
        let gateway = request.into_inner().gateway;
        // Pre-negotiation OpenShell sends an empty Describe request. Never
        // downgrade a peer that sent incompatible protocol metadata.
        if !self.legacy_buffered || gateway.is_some() {
            validate_gateway_metadata(family, NAME, Some(&extension), gateway)
                .map_err(|_| Status::failed_precondition("incompatible OpenShell middleware"))?;
        }
        let bindings = vec![MiddlewareBinding {
            operation: SupervisorMiddlewareOperation::HttpRequest as i32,
            phase: SupervisorMiddlewarePhase::PreCredentials as i32,
            max_payload_bytes: LIMIT,
            ..Default::default()
        }];
        #[cfg(unix)]
        let bindings = if self.guard.observer.is_some() {
            let mut both = bindings;
            both.push(MiddlewareBinding {
                operation: SupervisorMiddlewareOperation::HttpResponse as i32,
                phase: SupervisorMiddlewarePhase::PreReturn as i32,
                max_payload_bytes: LIMIT,
                ..Default::default()
            });
            both
        } else {
            bindings
        };
        Ok(Response::new(MiddlewareManifest {
            name: NAME.into(),
            service_version: env!("CARGO_PKG_VERSION").into(),
            bindings,
            extension: Some(extension),
            ..Default::default()
        }))
    }

    async fn validate_config(
        &self,
        request: Request<ValidateConfigRequest>,
    ) -> Result<Response<ValidateConfigResponse>, Status> {
        let input = request.into_inner();
        let valid = input.middleware_name == NAME && hook::valid_config(input.config.as_ref());
        Ok(Response::new(ValidateConfigResponse {
            valid,
            reason: if valid {
                String::new()
            } else {
                "expected one or more exact hostnames for messages, responses or chat_completions"
                    .into()
            },
        }))
    }

    async fn evaluate_http_request(
        &self,
        request: Request<HttpRequestEvaluation>,
    ) -> Result<Response<HttpRequestResult>, Status> {
        if !self.legacy_buffered {
            return Err(Status::unimplemented("requires HTTP hooks"));
        }
        Ok(Response::new(
            hook::buffered(&self.guard, request.into_inner()).await,
        ))
    }

    async fn evaluate_web_socket_session(
        &self,
        _: Request<Streaming<WebSocketSessionEvent>>,
    ) -> Result<Response<WebSocketResponseStream>, Status> {
        Err(Status::unimplemented("HTTP requests only"))
    }
}

#[tonic::async_trait]
impl HttpHooks for Decision {
    type EvaluateHttpRequestHookStream = HttpRequestHookResultStream;
    type EvaluateHttpResponseHookStream = HttpResponseHookResultStream;

    async fn evaluate_http_request_hook(
        &self,
        request: Request<Streaming<HttpRequestHookEvent>>,
    ) -> Result<Response<HttpRequestHookResultStream>, Status> {
        hook::inspect(self.clone(), request.into_inner())
            .await
            .map(Response::new)
    }

    async fn evaluate_http_response_hook(
        &self,
        _request: Request<Streaming<HttpResponseHookEvent>>,
    ) -> Result<Response<HttpResponseHookResultStream>, Status> {
        #[cfg(unix)]
        if let Some(observer) = &self.observer {
            return observer
                .inspect(_request.into_inner())
                .await
                .map(Response::new);
        }
        Err(Status::unimplemented("HTTP requests only"))
    }
}

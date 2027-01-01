// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Operator-run, loopback-only OpenShell middleware for the experimental Claude Code configuration.

#[cfg(test)]
mod benchmark;
mod decision;
mod hook;
mod policy;

use clap::Parser;
use decision::Decision;
use openshell_core::{
    extension_protocol::{
        ExtensionFamily, http_hooks_middleware_metadata, validate_gateway_metadata,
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
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = Args::parse();
    let guard = Decision::new(args.decision_port)?;
    router(guard)
        .serve(([127, 0, 0, 1], args.port).into())
        .await?;
    Ok(())
}

fn router(guard: Decision) -> tonic::transport::server::Router {
    Server::builder()
        .add_service(SupervisorMiddlewareServer::new(guard.clone()))
        .add_service(
            HttpHooksServer::new(guard)
                .max_decoding_message_size(MESSAGE_LIMIT)
                .max_encoding_message_size(MESSAGE_LIMIT),
        )
}

#[tonic::async_trait]
impl SupervisorMiddleware for Decision {
    type EvaluateWebSocketSessionStream = WebSocketResponseStream;

    async fn describe(
        &self,
        request: Request<MiddlewareDescribeRequest>,
    ) -> Result<Response<MiddlewareManifest>, Status> {
        let extension = http_hooks_middleware_metadata(NAME, openshell_core::VERSION);
        validate_gateway_metadata(
            ExtensionFamily::SupervisorMiddleware,
            NAME,
            Some(&extension),
            request.into_inner().gateway,
        )
        .map_err(|_| Status::failed_precondition("incompatible OpenShell HTTP hooks"))?;
        Ok(Response::new(MiddlewareManifest {
            name: NAME.into(),
            service_version: env!("CARGO_PKG_VERSION").into(),
            bindings: vec![MiddlewareBinding {
                operation: SupervisorMiddlewareOperation::HttpRequest as i32,
                phase: SupervisorMiddlewarePhase::PreCredentials as i32,
                max_payload_bytes: LIMIT,
                ..Default::default()
            }],
            extension: Some(extension),
            ..Default::default()
        }))
    }

    async fn validate_config(
        &self,
        request: Request<ValidateConfigRequest>,
    ) -> Result<Response<ValidateConfigResponse>, Status> {
        let valid = request
            .into_inner()
            .config
            .is_none_or(|config| config.fields.is_empty());
        Ok(Response::new(ValidateConfigResponse {
            valid,
            reason: if valid {
                String::new()
            } else {
                "this guard accepts no settings".into()
            },
        }))
    }

    async fn evaluate_http_request(
        &self,
        _: Request<HttpRequestEvaluation>,
    ) -> Result<Response<HttpRequestResult>, Status> {
        Err(Status::unimplemented("requires HTTP hooks"))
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
        _: Request<Streaming<HttpResponseHookEvent>>,
    ) -> Result<Response<HttpResponseHookResultStream>, Status> {
        Err(Status::unimplemented("HTTP requests only"))
    }
}

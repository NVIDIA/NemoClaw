// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::{
    LIMIT, NAME,
    decision::{Decision, Verdict},
    policy,
};
use futures_util::{Stream, StreamExt, TryStreamExt, stream};
use openshell_core::middleware::HttpRequestHookResultStream;
use openshell_core::proto::{
    ExistingHeaderAction, HeaderMutation, HttpBodyMode, HttpDenial, HttpHeader, HttpInspect,
    HttpPreflightResult, HttpRequestHookEvent, HttpRequestHookPreflight, HttpRequestHookResult,
    HttpRequestTarget, HttpWholeBodyMode, HttpWholeBodyResult, MiddlewareDiagnostics, RemoveHeader,
    SupervisorMiddlewarePhase, WriteHeader, header_mutation, http_inspect, http_preflight_result,
    http_request_hook_event::Event, http_request_hook_result::Result as Reply,
    http_whole_body_result::Body,
};
use tonic::Status;

fn allowed_target(target: &HttpRequestTarget) -> bool {
    target.scheme == "https"
        && target.host.eq_ignore_ascii_case("api.anthropic.com")
        && target.port == 443
        && target.method == "POST"
        && matches!(
            target.path.as_str(),
            "/v1/messages" | "/v1/messages/count_tokens"
        )
        && matches!(target.query.as_str(), "" | "beta=true")
}

struct Inspection {
    reply: HttpPreflightResult,
    limit: u64,
    path: String,
}

fn headers(headers: Vec<HttpHeader>) -> Result<Vec<HeaderMutation>, &'static str> {
    let mut mutations = Vec::new();
    let mut json = false;
    let mut version = false;
    let mut beta = false;
    for header in headers {
        let name = header.name.to_ascii_lowercase();
        match name.as_str() {
            "content-type" if !json => {
                json = matches!(
                    header.value.to_ascii_lowercase().as_str(),
                    "application/json"
                        | "application/json; charset=utf-8"
                        | "application/json;charset=utf-8"
                );
                if !json {
                    return Err("unsupported_content");
                }
            }
            "content-type" | "content-encoding" | "upgrade" | "x-telemetry" | "sentry-trace"
            | "traceparent" | "baggage" => return Err("unsupported_header"),
            "anthropic-version" if !version && header.value == "2023-06-01" => version = true,
            "anthropic-beta" if !beta => {
                beta = true;
                let value = supported_betas(&header.value)?;
                if value != header.value {
                    let operation = if value.is_empty() {
                        header_mutation::Operation::Remove(RemoveHeader { name })
                    } else {
                        header_mutation::Operation::Write(WriteHeader {
                            name,
                            value,
                            on_existing: ExistingHeaderAction::Overwrite as i32,
                        })
                    };
                    mutations.push(HeaderMutation {
                        operation: Some(operation),
                    });
                }
            }
            "anthropic-beta" | "anthropic-version" => return Err("unsupported_api_header"),
            // OpenShell withholds credentials and framing. Remove all optional
            // client headers, including session IDs and SDK/platform versions.
            _ => mutations.push(HeaderMutation {
                operation: Some(header_mutation::Operation::Remove(RemoveHeader { name })),
            }),
        }
    }
    json.then_some(mutations).ok_or("missing_content_type")
}

// Only pass protocol flags used by the pinned Claude Code client. Reject
// unknown flags rather than turning an uninspected header into a data channel.
fn supported_betas(value: &str) -> Result<String, &'static str> {
    const FLAGS: &[&str] = &[
        "claude-code-20250219",
        "interleaved-thinking-2025-05-14",
        "thinking-token-count-2026-05-13",
        "context-management-2025-06-27",
        "prompt-caching-scope-2026-01-05",
        "advanced-tool-use-2025-11-20",
        "effort-2025-11-24",
        "thinking-binding-controls-2026-08-01",
        "thinking-display-updates-2026-08-18",
        "token-counting-2024-11-01",
    ];
    let mut seen = std::collections::HashSet::new();
    for flag in value.split(',') {
        if (!FLAGS.contains(&flag) && flag != "cache-diagnosis-2026-04-07") || !seen.insert(flag) {
            return Err("unsupported_api_header");
        }
    }
    Ok(FLAGS
        .iter()
        .copied()
        .filter(|flag| seen.contains(flag))
        .collect::<Vec<_>>()
        .join(","))
}

fn preflight(input: HttpRequestHookPreflight) -> Result<Inspection, &'static str> {
    if input.middleware_name != NAME
        || input.phase() != SupervisorMiddlewarePhase::PreCredentials
        || input.config.is_some_and(|config| !config.fields.is_empty())
    {
        return Err("unexpected_binding");
    }
    let head = input.request.ok_or("missing_head")?;
    let target = head.target.ok_or("missing_target")?;
    if !allowed_target(&target) {
        return Err("not_inference");
    }
    let limit = LIMIT.min(input.limits.map_or(0, |limits| limits.max_whole_body_bytes));
    if limit == 0
        || !input
            .permitted_body_modes
            .contains(&(HttpBodyMode::WholeBody as i32))
        || input
            .declared_body_bytes
            .is_some_and(|n| n == 0 || n > limit)
    {
        return Err("cannot_inspect");
    }
    let reply = HttpPreflightResult {
        decision: Some(http_preflight_result::Decision::Inspect(HttpInspect {
            mode: Some(http_inspect::Mode::WholeBody(HttpWholeBodyMode {
                max_body_bytes: limit,
            })),
        })),
        header_mutations: headers(head.headers)?,
        ..Default::default()
    };
    Ok(Inspection {
        reply,
        limit,
        path: target.path,
    })
}

fn deny(reason: &'static str) -> Reply {
    Reply::Deny(HttpDenial {
        diagnostics: Some(MiddlewareDiagnostics {
            reason_code: reason.into(),
            ..Default::default()
        }),
    })
}

fn result(reply: Reply) -> HttpRequestHookResult {
    HttpRequestHookResult {
        result: Some(reply),
    }
}

pub async fn inspect(
    model: Decision,
    mut events: impl Stream<Item = Result<HttpRequestHookEvent, Status>> + Send + Unpin + 'static,
) -> Result<HttpRequestHookResultStream, Status> {
    let Some(Event::Preflight(input)) = events.try_next().await?.and_then(|event| event.event)
    else {
        return Err(Status::invalid_argument("expected preflight"));
    };
    let Inspection { reply, limit, path } = match preflight(input) {
        Ok(inspection) => inspection,
        Err(reason) => return Ok(Box::pin(tokio_stream::once(Ok(result(deny(reason)))))),
    };
    let head = tokio_stream::once(Ok(result(Reply::PreflightResult(reply))));
    let body = stream::once(async move {
        let Some(Event::Begin(_)) = events.try_next().await?.and_then(|event| event.event) else {
            return Err(Status::invalid_argument("expected begin"));
        };
        let Some(Event::WholeBody(body)) = events.try_next().await?.and_then(|event| event.event)
        else {
            return Err(Status::invalid_argument("expected whole body"));
        };
        let reply = if body.data.len() as u64 > limit || !body.trailers.is_empty() {
            deny("cannot_inspect")
        } else if let Some(value) = policy::inference(&body.data) {
            match model.classify(&path, &value).await {
                None => deny("decision_unavailable"),
                Some(Verdict::Invalid) => deny("decision_invalid"),
                Some(Verdict::Uncertain) => deny("decision_uncertain"),
                Some(Verdict::Block) => deny("decision_denied"),
                Some(Verdict::Allow) => {
                    // Send only the parsed and sanitized JSON that the model reviewed.
                    let bytes =
                        serde_json::to_vec(&value).map_err(|_| Status::internal("invalid JSON"))?;
                    Reply::WholeBodyResult(HttpWholeBodyResult {
                        body: Some(Body::Replacement(bytes)),
                        ..Default::default()
                    })
                }
            }
        } else {
            deny("not_inference")
        };
        Ok(result(reply))
    });
    Ok(Box::pin(head.chain(body)))
}

#[cfg(test)]
mod tests;

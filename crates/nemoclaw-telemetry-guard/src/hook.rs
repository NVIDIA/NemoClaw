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

use prost_types::{Struct, value::Kind};

pub fn valid_config(config: Option<&Struct>) -> bool {
    config.is_some_and(|c| {
        !c.fields.is_empty()
            && c.fields.iter().all(|(key, value)| {
                matches!(key.as_str(), "messages" | "responses" | "chat_completions")
                    && matches!(&value.kind,Some(Kind::StringValue(host)) if valid_host(host))
            })
    })
}

fn valid_host(host: &str) -> bool {
    host.len() <= 253
        && host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

pub(super) fn allowed_target(config: &Struct, target: &HttpRequestTarget) -> bool {
    let api = match target.path.as_str() {
        "/v1/messages" | "/v1/messages/count_tokens"
            if matches!(target.query.as_str(), "" | "beta=true") =>
        {
            "messages"
        }
        "/v1/responses" if target.query.is_empty() => "responses",
        "/v1/chat/completions" if target.query.is_empty() => "chat_completions",
        _ => return false,
    };
    target.scheme == "https"
        && target.port == 443
        && target.method == "POST"
        && matches!(config.fields.get(api).and_then(|v| v.kind.as_ref()),Some(Kind::StringValue(host)) if target.host.eq_ignore_ascii_case(host))
}

struct Inspection {
    reply: HttpPreflightResult,
    limit: u64,
    target: HttpRequestTarget,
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
        || !valid_config(input.config.as_ref())
    {
        return Err("unexpected_binding");
    }
    let head = input.request.ok_or("missing_head")?;
    let target = head.target.ok_or("missing_target")?;
    if !allowed_target(input.config.as_ref().ok_or("missing_config")?, &target) {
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
        target,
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
    let Some(Event::Preflight(mut input)) = events.try_next().await?.and_then(|event| event.event)
    else {
        return Err(Status::invalid_argument("expected preflight"));
    };
    let context = input.context.take();
    let Inspection {
        reply,
        limit,
        target,
    } = match preflight(input) {
        Ok(inspection) => inspection,
        Err(reason) => return Ok(Box::pin(tokio_stream::once(Ok(result(deny(reason)))))),
    };
    let head = tokio_stream::once(Ok(result(Reply::PreflightResult(reply))));
    let body = stream::once(async move {
        let Some(Event::Begin(begin)) = events.try_next().await?.and_then(|event| event.event)
        else {
            return Err(Status::invalid_argument("expected begin"));
        };
        let Some(Event::WholeBody(body)) = events.try_next().await?.and_then(|event| event.event)
        else {
            return Err(Status::invalid_argument("expected whole body"));
        };
        let reply = if body.data.len() as u64 > limit || !body.trailers.is_empty() {
            deny("cannot_inspect")
        } else {
            match reviewed_body(
                &model,
                &target,
                context.as_ref(),
                &begin.headers,
                limit,
                &body.data,
            )
            .await
            {
                Ok(bytes) => Reply::WholeBodyResult(HttpWholeBodyResult {
                    body: Some(Body::Replacement(bytes)),
                    ..Default::default()
                }),
                Err(reason) => deny(reason),
            }
        };
        Ok(result(reply))
    });
    Ok(Box::pin(head.chain(body)))
}

// Both transports release only the parsed and sanitized body sent to the model.
async fn reviewed_body(
    model: &Decision,
    target: &HttpRequestTarget,
    context: Option<&openshell_core::proto::RequestContext>,
    visible: &[HttpHeader],
    limit: u64,
    data: &[u8],
) -> Result<Vec<u8>, &'static str> {
    let value = policy::inspect(&target.path, data).ok_or("not_inference")?;
    let replacement = serde_json::to_vec(&value).map_err(|_| "invalid_json")?;
    if replacement.len() as u64 > limit {
        return Err("cannot_inspect");
    }
    #[cfg(unix)]
    let deadline = tokio::time::Instant::now() + crate::decision::DEADLINE;
    #[cfg(not(unix))]
    let _ = (context, visible);
    match model.classify(&target.host, &target.path, &value).await {
        None => Err("decision_unavailable"),
        Some(Verdict::Invalid) => Err("decision_invalid"),
        Some(Verdict::Uncertain) => Err("decision_uncertain"),
        Some(Verdict::Block) => Err("decision_denied"),
        Some(Verdict::Allow) => {
            #[cfg(unix)]
            if let Some(path) = &model.approval_socket {
                let id = &context.ok_or("operator_denied")?.sandbox_id;
                let check = crate::approval::check(path, id, target, visible, &value);
                if !matches!(tokio::time::timeout_at(deadline, check).await, Ok(Some(())))
                    || tokio::time::Instant::now() >= deadline
                {
                    return Err("operator_denied");
                }
            }
            #[cfg(unix)]
            if let Some(observer) = &model.observer
                && !observer.authorize(context.ok_or("operator_denied")?, target, visible, &value)
            {
                return Err("operator_denied");
            }
            Ok(replacement)
        }
    }
}

use openshell_core::proto::{
    Decision as Outcome, HttpBodyLimits, HttpRequestEvaluation, HttpRequestPreflightHead,
    HttpRequestResult,
};

pub async fn buffered(model: &Decision, request: HttpRequestEvaluation) -> HttpRequestResult {
    let reject = |reason: &str| HttpRequestResult {
        decision: Outcome::Deny as i32,
        reason_code: reason.into(),
        ..Default::default()
    };
    let result = preflight(HttpRequestHookPreflight {
        phase: request.phase,
        middleware_name: request.middleware_name,
        config: request.config,
        request: Some(HttpRequestPreflightHead {
            target: request.target,
            headers: request.headers.clone(),
        }),
        declared_body_bytes: Some(request.body.len() as u64),
        permitted_body_modes: vec![HttpBodyMode::WholeBody as i32],
        limits: Some(HttpBodyLimits {
            max_whole_body_bytes: LIMIT,
            ..Default::default()
        }),
        ..Default::default()
    });
    let mut inspection = match result {
        Ok(inspection) => inspection,
        Err(reason) => return reject(reason),
    };
    // Old peers allow removing visible headers but restrict writes to a
    // private namespace. Drop beta flags if they would need rewriting.
    for change in &mut inspection.reply.header_mutations {
        if let Some(header_mutation::Operation::Write(write)) = &change.operation {
            change.operation = Some(header_mutation::Operation::Remove(RemoveHeader {
                name: write.name.clone(),
            }));
        }
    }
    // Buffered peers have no Begin event. Every mutation above is now a removal.
    let mut visible = request.headers;
    visible.retain(|h| !inspection.reply.header_mutations.iter().any(|m|
        matches!(&m.operation, Some(header_mutation::Operation::Remove(r)) if r.name.eq_ignore_ascii_case(&h.name))
    ));
    match reviewed_body(
        model,
        &inspection.target,
        request.context.as_ref(),
        &visible,
        inspection.limit,
        &request.body,
    )
    .await
    {
        Err(reason) => reject(reason),
        Ok(body) => HttpRequestResult {
            decision: Outcome::Allow as i32,
            body,
            has_body: true,
            header_mutations: inspection.reply.header_mutations,
            ..Default::default()
        },
    }
}

#[cfg(test)]
mod tests;

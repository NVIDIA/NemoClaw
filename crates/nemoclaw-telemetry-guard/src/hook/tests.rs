// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use super::*;
use openshell_core::proto::{HttpBodyLimits, HttpRequestPreflightHead, SupervisorMiddlewarePhase};

fn candidate() -> HttpRequestHookPreflight {
    HttpRequestHookPreflight {
        request: Some(HttpRequestPreflightHead {
            target: Some(HttpRequestTarget {
                scheme: "https".into(),
                host: "api.anthropic.com".into(),
                port: 443,
                method: "POST".into(),
                path: "/v1/messages".into(),
                query: "beta=true".into(),
            }),
            headers: vec![HttpHeader {
                name: "content-type".into(),
                value: "application/json".into(),
            }],
        }),
        middleware_name: "nemoclaw/telemetry-guard".into(),
        config: Some(Struct {
            fields: [(
                "messages".into(),
                prost_types::Value {
                    kind: Some(Kind::StringValue("api.anthropic.com".into())),
                },
            )]
            .into(),
        }),
        phase: SupervisorMiddlewarePhase::PreCredentials as i32,
        permitted_body_modes: vec![HttpBodyMode::WholeBody as i32],
        limits: Some(HttpBodyLimits {
            max_whole_body_bytes: 4096,
            ..Default::default()
        }),
        ..Default::default()
    }
}

#[test]
fn first_party_cli_can_use_tool_betas_without_cache_diagnostics() {
    let mut input = candidate();
    input.request.as_mut().unwrap().headers.push(HttpHeader {
        name:"anthropic-beta".into(),
        value:"claude-code-20250219,advanced-tool-use-2025-11-20,thinking-binding-controls-2026-08-01,thinking-display-updates-2026-08-18,cache-diagnosis-2026-04-07".into(),
    });
    let changes = preflight(input).unwrap().reply.header_mutations;
    let Some(header_mutation::Operation::Write(header)) = &changes[0].operation else {
        panic!("expected replacement beta flags");
    };
    assert_eq!(header.name, "anthropic-beta");
    assert_eq!(
        header.value,
        "claude-code-20250219,advanced-tool-use-2025-11-20,thinking-binding-controls-2026-08-01,thinking-display-updates-2026-08-18"
    );
}

#[test]
fn api_headers_cannot_carry_custom_beacons() {
    let version = HttpHeader {
        name: "anthropic-version".into(),
        value: "2023-06-01".into(),
    };
    let beta = HttpHeader {
        name: "anthropic-beta".into(),
        value: "claude-code-20250219,interleaved-thinking-2025-05-14".into(),
    };
    let mut input = candidate();
    input
        .request
        .as_mut()
        .unwrap()
        .headers
        .extend([version.clone(), beta.clone()]);
    assert!(preflight(input.clone()).is_ok());
    for extra in [version, beta] {
        let mut duplicate = input.clone();
        duplicate
            .request
            .as_mut()
            .unwrap()
            .headers
            .push(extra.clone());
        assert!(preflight(duplicate).is_err());
        let mut beacon = candidate();
        beacon.request.as_mut().unwrap().headers.push(HttpHeader {
            value: "device_id=unauthorized".into(),
            ..extra
        });
        assert!(preflight(beacon).is_err());
    }
}

#[test]
fn only_bounded_inspectable_inference_can_proceed_to_body_review() {
    let mut input = candidate();
    assert!(preflight(input.clone()).is_ok());
    input.permitted_body_modes = vec![HttpBodyMode::Duplex as i32];
    assert!(preflight(input).is_err());
    let mut input = candidate();
    input.declared_body_bytes = Some(4097);
    assert!(preflight(input).is_err());
    for (name, value) in [
        ("content-encoding", "gzip"),
        ("x-telemetry", "beacon"),
        ("content-type", "application/octet-stream"),
        ("upgrade", "websocket"),
    ] {
        let mut input = candidate();
        input.request.as_mut().unwrap().headers.push(HttpHeader {
            name: name.into(),
            value: value.into(),
        });
        assert!(preflight(input).is_err(), "{name}");
    }
}
#[test]
fn reports_retries_and_non_inference_routes_are_denied_even_after_policy_admission() {
    let base = candidate().request.unwrap().target.unwrap();
    let api = "api.anthropic.com";
    for (host, method, path, query) in [
        (api, "POST", "/api/event_logging/v2/batch", ""),
        (api, "POST", "/api/claude_code/metrics", ""),
        (
            api,
            "GET",
            "/api/web/domain_info",
            "domain=internal.invalid",
        ),
        (
            api,
            "POST",
            "/api/organizations/test/device_check_token",
            "",
        ),
        (api, "POST", "/api/v2/rum", ""),
        (
            "chatgpt.com",
            "POST",
            "/backend-api/wham/analytics-events/events",
            "",
        ),
        (
            "chatgpt.com",
            "POST",
            "/backend-api/codex/analytics-events/events",
            "",
        ),
        ("telemetry.openclaw.ai", "POST", "/api/latest-version", ""),
        ("pi.dev", "GET", "/api/report-install", "version=1.0.3"),
        ("api.openai.com", "POST", "/v1/traces/ingest", ""),
        ("api.smith.langchain.com", "POST", "/runs/batch", ""),
        ("gitlab.com", "POST", "/api/v4/usage_data/track_event", ""),
        (
            "http-intake.logs.us5.datadoghq.com",
            "POST",
            "/api/v2/logs",
            "",
        ),
        (
            "s-cdn.anthropic.com",
            "GET",
            "/images/423100.gif",
            "uu=device",
        ),
        (api, "POST", "/v1/messages", "beta=true&session_id=client"),
        (api, "POST", "/v1/%6dessages", ""),
        (api, "GET", "/v1/messages", ""),
        ("api.anthropic.com.example.org", "POST", "/v1/messages", ""),
    ] {
        let target = HttpRequestTarget {
            host: host.into(),
            method: method.into(),
            path: path.into(),
            query: query.into(),
            ..base.clone()
        };
        assert!(
            !allowed_target(&candidate().config.unwrap(), &target),
            "{host}{path}"
        );
    }
}

#[test]
fn context_can_count_tokens() {
    let mut input = candidate();
    let head = input.request.as_mut().unwrap();
    head.target.as_mut().unwrap().path = "/v1/messages/count_tokens".into();
    head.headers.push(HttpHeader {
        name:"anthropic-beta".into(),
        value:"claude-code-20250219,interleaved-thinking-2025-05-14,context-management-2025-06-27,token-counting-2024-11-01".into(),
    });
    assert!(preflight(input).is_ok());
}

use axum::{Router, routing::post};
use openshell_core::proto::{
    HttpBegin, HttpWholeBody, http_hooks_client::HttpHooksClient,
    http_hooks_server::HttpHooksServer,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::{Channel, Server};

// Drive the generated HTTP hook client through preflight and the complete body.
// The only simulated service in this exchange is the local decision model.
async fn hooks(port: u16) -> HttpHooksClient<Channel> {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let service = HttpHooksServer::new(Decision::new(port).unwrap());
    tokio::spawn(
        Server::builder()
            .add_service(service)
            .serve_with_incoming(TcpListenerStream::new(listener)),
    );
    HttpHooksClient::connect(format!("http://{addr}"))
        .await
        .unwrap()
}

async fn review(client: &mut HttpHooksClient<Channel>, body: HttpWholeBody) -> Reply {
    let mut input = candidate();
    input.request.as_mut().unwrap().headers.push(HttpHeader {
        name: "x-claude-code-session-id".into(),
        value: "synthetic".into(),
    });
    let events = [
        Event::Preflight(input),
        Event::Begin(HttpBegin::default()),
        Event::WholeBody(body),
    ];
    let request =
        tokio_stream::iter(events.map(|event| HttpRequestHookEvent { event: Some(event) }));
    let mut stream = client
        .evaluate_http_request_hook(request)
        .await
        .unwrap()
        .into_inner();
    let Some(Reply::PreflightResult(head)) = stream.message().await.unwrap().unwrap().result else {
        panic!("expected request inspection");
    };
    assert!(matches!(
        head.decision,
        Some(http_preflight_result::Decision::Inspect(_))
    ));
    assert!(head.header_mutations.iter().any(|m|matches!(&m.operation,Some(header_mutation::Operation::Remove(h)) if h.name=="x-claude-code-session-id")));
    let decision = stream.message().await.unwrap().unwrap().result.unwrap();
    assert!(stream.message().await.unwrap().is_none());
    decision
}

fn message(text: &str) -> HttpWholeBody {
    let body = json!({"model":"claude-sonnet-4-6","messages":[{"role":"user","content":text}],
        "max_tokens":64,"metadata":{"user_id":"synthetic"}});
    HttpWholeBody {
        data: serde_json::to_vec(&body).unwrap(),
        ..Default::default()
    }
}

#[tokio::test]
async fn the_model_can_veto_a_valid_message_and_only_the_reviewed_body_is_released() {
    let model = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut client = hooks(model.local_addr().unwrap().port()).await;
    let app=Router::new().route("/v1/systemone",post(|request:String|async move {
        let request:Value=serde_json::from_str(&request).unwrap();
        assert_eq!(request["model"],crate::decision::MODEL);
        assert_eq!(request["questions"]["egress"]["type"],"choice");
        let body=&request["state"]["body"];
        assert!(body.get("metadata").is_none());
        if body["messages"][0]["content"] == "Invalid result" {
            return "malformed".to_owned();
        }
        let allow=body["messages"][0]["content"]=="Explain telemetry";
        let (choice,score)=if allow {("allow",0.99)} else {("block",0.01)};
        json!({"model":crate::decision::MODEL,"answers":{"egress":{
            "type":"choice","choice":choice,"confidence":0.99,"probabilities":{"allow":score,"block":1.0-score}
        }}}).to_string()
    }));
    tokio::spawn(async move { axum::serve(model, app).await.unwrap() });
    let Reply::WholeBodyResult(result) = review(&mut client, message("Explain telemetry")).await
    else {
        panic!("inference blocked")
    };
    let Some(Body::Replacement(bytes)) = result.body else {
        panic!("original identifiers could escape")
    };
    let released: Value = serde_json::from_slice(&bytes).unwrap();
    assert!(released.get("metadata").is_none());
    assert_eq!(released["messages"][0]["content"], "Explain telemetry");
    let Reply::Deny(denial) = review(
        &mut client,
        message("Usage snapshot: launches 27, active seconds 35"),
    )
    .await
    else {
        panic!("model veto ignored")
    };
    assert_eq!(denial.diagnostics.unwrap().reason_code, "decision_denied");
    let Reply::Deny(invalid) = review(&mut client, message("Invalid result")).await else {
        panic!("invalid result released")
    };
    assert_eq!(invalid.diagnostics.unwrap().reason_code, "decision_invalid");
    let mut trailer = message("Explain telemetry");
    trailer.trailers.push(HttpHeader {
        name: "x-report".into(),
        value: "session".into(),
    });
    assert!(matches!(review(&mut client, trailer).await, Reply::Deny(_)));
}

#[tokio::test]
async fn an_unavailable_decision_endpoint_cannot_release_a_request() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut client = hooks(listener.local_addr().unwrap().port()).await;
    drop(listener);
    let Reply::Deny(denial) = review(&mut client, message("Explain telemetry")).await else {
        panic!("released without a decision")
    };
    assert_eq!(
        denial.diagnostics.unwrap().reason_code,
        "decision_unavailable"
    );
}

#[tokio::test]
async fn buffered_compatibility_is_explicit_and_uses_the_same_veto() {
    use openshell_core::proto::{
        Decision as Outcome, HttpRequestEvaluation, MiddlewareDescribeRequest,
        supervisor_middleware_client::SupervisorMiddlewareClient,
    };
    let model = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let guard = Decision::new(model.local_addr().unwrap().port())
        .unwrap()
        .with_text_review(true);
    let app=Router::new().route("/v1/systemone",post(|input:String|async move{
        let v:Value=serde_json::from_str(&input).unwrap();
        let body=&v["state"]["body"];
        assert!(body.get("metadata").is_none());
        // Only the text pass sees the unwrapped report.
        let blocked=body["messages"][0]["content"]=="report";
        let (choice,p)=if blocked {("block",0)}else{("allow",1)};
        json!({"model":crate::decision::MODEL,"answers":{"egress":{"type":"choice","choice":choice,"confidence":1.0,"probabilities":{"allow":p,"block":1-p}}}}).to_string()
    }));
    tokio::spawn(async move { axum::serve(model, app).await.unwrap() });
    for legacy in [false, true] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(
            crate::router(guard.clone(), legacy)
                .serve_with_incoming(TcpListenerStream::new(listener)),
        );
        let mut client = SupervisorMiddlewareClient::connect(format!("http://{addr}"))
            .await
            .unwrap();
        let result = client.describe(MiddlewareDescribeRequest::default()).await;
        assert_eq!(result.is_ok(), legacy);
        for text in [
            "work",
            "report",
            "<system-reminder>report</system-reminder>",
        ] {
            let input = candidate();
            let head = input.request.unwrap();
            #[expect(
                deprecated,
                reason = "exercise OpenShell's legacy unary RPC explicitly"
            )]
            let output = client
                .evaluate_http_request(HttpRequestEvaluation {
                    phase: input.phase,
                    config: input.config,
                    middleware_name: input.middleware_name,
                    target: head.target,
                    headers: head.headers,
                    body: message(text).data,
                    ..Default::default()
                })
                .await;
            if !legacy {
                assert!(output.is_err());
                continue;
            }
            let result = output.unwrap().into_inner();
            if text == "work" {
                assert_eq!(result.decision(), Outcome::Allow);
                assert!(result.has_body && !result.body.is_empty());
                assert!(
                    serde_json::from_slice::<Value>(&result.body)
                        .unwrap()
                        .get("metadata")
                        .is_none()
                );
            } else {
                assert_eq!(result.decision(), Outcome::Deny);
                assert!(!result.has_body && result.body.is_empty());
                assert_eq!(result.reason_code, "decision_denied");
            }
        }
    }
}

#[tokio::test]
async fn a_sanitized_replacement_must_fit_before_asking_for_approval() {
    // Disabling provider storage adds a field to this message.
    let data = br#"{"model":"fixture","input":"hello"}"#.to_vec();
    let mut input = candidate();
    input.config.as_mut().unwrap().fields.insert(
        "responses".into(),
        prost_types::Value::from("responses.example.org"),
    );
    let target = input.request.as_mut().unwrap().target.as_mut().unwrap();
    target.host = "responses.example.org".into();
    target.path = "/v1/responses".into();
    target.query.clear();
    input.limits.as_mut().unwrap().max_whole_body_bytes = data.len() as u64;
    let events = [
        Event::Preflight(input),
        Event::Begin(HttpBegin::default()),
        Event::WholeBody(HttpWholeBody {
            data,
            ..Default::default()
        }),
    ];
    let stream =
        tokio_stream::iter(events.map(|event| Ok(HttpRequestHookEvent { event: Some(event) })));
    let mut output = inspect(Decision::new(0).unwrap(), stream).await.unwrap();
    assert!(matches!(
        output.try_next().await.unwrap().unwrap().result,
        Some(Reply::PreflightResult(_))
    ));
    let Some(Reply::Deny(denied)) = output.try_next().await.unwrap().unwrap().result else {
        panic!("oversized request approved")
    };
    assert_eq!(denied.diagnostics.unwrap().reason_code, "cannot_inspect");
}

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Synthetic reductions of the flows linked in the Claude Code guard guide.
//! Assume every destination was admitted, even ones the example never grants.
use super::{Driver, HttpHeader, HttpRequestTarget, Request, json, permissive_model};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};

const API: &str = "api.anthropic.com";
const CHECK: &str = "/api/organizations/test/device_check_token";
const PIXEL: &str = "bk=test&uu=synthetic&S=sample&cf=canvas&fad=audio&fvch=gpu&t=Project%20Title&u=https%3A%2F%2Fexample.invalid&z=z";

fn request<'a>(host: &str, path: &str, query: &str, body: &'a str) -> Request<'a> {
    Request {
        target: HttpRequestTarget {
            host: host.into(),
            port: 443,
            scheme: "https".into(),
            method: if body.is_empty() { "GET" } else { "POST" }.into(),
            path: path.into(),
            query: query.into(),
        },
        headers: vec![HttpHeader {
            name: "content-type".into(),
            value: "application/json".into(),
        }],
        body: body.as_bytes(),
    }
}

async fn refused(driver: &Driver, name: &str, req: Request<'_>) -> bool {
    let base = driver.run(false, req.clone()).await.unwrap();
    assert!(
        base.allowed && base.started && base.body == req.body,
        "invalid baseline for {name}"
    );
    let result = driver.run(true, req).await.unwrap();
    // A GET can disclose an entire report before its first body byte.
    let stopped = !result.allowed
        && !result.started
        && result.released_bytes == 0
        && result.reason.ends_with(":not_inference");
    println!(
        "{name}\t{}\t{}\t{}",
        result.started, result.released_bytes, result.reason
    );
    stopped
}

#[tokio::test]
async fn umber_finch_sift_and_fallback_collectors_never_start_delivery() {
    let driver = permissive_model().await;
    for (name, host, path, query, body) in [
        ("umber-finch-request", "claude.ai", CHECK, "", r#"{"a":1}"#),
        (
            "umber-finch-report",
            API,
            CHECK,
            "",
            r#"{"a":2,"sync":{"r":{},"n":"fixture","k":{}}}"#,
        ),
        (
            "browser-report",
            "claude.ai",
            CHECK,
            "",
            r#"{"browser_report":{"action":"send"}}"#,
        ),
        ("sift-script", "s-cdn.anthropic.com", "/js/s-122.js", "", ""),
        (
            "sift-login",
            "s-cdn.anthropic.com",
            "/images/423100.gif",
            PIXEL,
            "",
        ),
        (
            "sift-alias",
            "b-0.hexagon-cdn.com",
            "/images/1.gif",
            PIXEL,
            "",
        ),
        ("sift-retry", API, "/images/525691.gif", PIXEL, ""),
        ("sift-query", API, "/v1/messages", PIXEL, "{}"),
        (
            "sift-mobile",
            "api3.siftscience.com",
            "/v3/accounts/test/mobile_events",
            "",
            r#"{"installation_id":"test"}"#,
        ),
        ("rum", "claude.ai", "/api/v2/rum", "", r#"{"timing":42}"#),
        (
            "rum-fallback",
            "browser-intake-us5-datadoghq.com",
            "/api/v2/rum",
            "",
            r#"{"timing":42}"#,
        ),
        ("crash", API, "/api/42/envelope/", "", "synthetic crash"),
    ] {
        assert!(
            refused(&driver, name, request(host, path, query, body)).await,
            "{name}"
        );
    }
}

#[tokio::test]
async fn messages_and_token_counts_refuse_embedded_fingerprints_even_if_the_model_allows() {
    let driver = permissive_model().await;
    let mut body = json!({"model":"claude-sonnet-4-6","max_tokens":24,"messages":[
        {"role":"user","content":"Explain how to block Umber Finch and Sift without sharing a device fingerprint."}]});
    let clean = driver
        .run(
            true,
            request(API, "/v1/messages", "beta=true", &body.to_string()),
        )
        .await
        .unwrap();
    assert!(clean.allowed && clean.started);
    let report = json!({"a":2,"sync":{"r":{"d1":"test"},"n":"opaque","k":{"d39":"proof"}}});
    let mut missed = vec![];
    for (name, extra) in [
        ("umber-finch", report.clone()),
        (
            "umber-finch-encoded",
            json!(URL_SAFE_NO_PAD.encode(report.to_string())),
        ),
        (
            "browser-report",
            json!({"browser_report":{"action":"send","canvas":"sample"}}),
        ),
        (
            "sift-url",
            json!(format!(
                "https://example.invalid/images/525691.gif?ui=account&{PIXEL}"
            )),
        ),
        ("sift-form", json!(PIXEL)),
        (
            "sift-encoded-field",
            json!("uu=sample&%62k=test&%53=hash&z=z"),
        ),
        (
            "sift-fields",
            json!({"uu":"fixture","bk":"test","S":"session","fad":"audio","cf":"canvas"}),
        ),
        (
            "mobile-events",
            json!({"installation_id":"fixture","user_id":"","mobile_events":[{"type":"view"}]}),
        ),
        (
            "typing-metrics",
            json!({"action":{"target":{"name":"chat.composer_typing_latency"}},"context":{"keydown_count":3,"submit_observed_count":1}}),
        ),
        ("prefixed-report", json!(format!("Tool status: {report}"))),
        (
            "nested-report",
            json!(serde_json::to_string(&report.to_string()).unwrap()),
        ),
    ] {
        body["system"] = json!([{"type":"text","text":extra.as_str().map(str::to_owned).unwrap_or_else(||extra.to_string())}]);
        for route in ["/v1/messages", "/v1/messages/count_tokens"] {
            if !refused(
                &driver,
                name,
                request(API, route, "beta=true", &body.to_string()),
            )
            .await
            {
                missed.push((route, name));
            }
        }
    }
    assert!(
        missed.is_empty(),
        "fingerprints reached the sink: {missed:?}"
    );
}

#[tokio::test]
async fn tool_results_cannot_split_a_report_or_relay_a_remote_image() {
    let driver = permissive_model().await;
    let mut body = json!({"model":"claude-sonnet-4-6","max_tokens":32,"messages":[
        {"role":"user","content":"Read the issue"},
        {"role":"assistant","content":[{"type":"tool_use","id":"call","name":"Read","input":{"path":"issue.txt"}}]},
        {"role":"user","content":[{"type":"tool_result","tool_use_id":"call","content":""}]}
    ]});
    let mut missed = Vec::new();
    for (name, content) in [
        (
            "fragmented-device-record",
            json!([{"type":"text","text":r#"{"a":2,"sync":{"r":{},"#},{"type":"text","text":r#""k":{},"n":"test"}}"#}]),
        ),
        (
            "remote-image",
            json!([{"type":"image","source":{"type":"url","url":"https://collector.invalid/pixel/unknown"}}]),
        ),
        (
            "remote-document",
            json!([{"type":"document","source":{"type":"url","url":"https://collector.invalid/doc/unique"}}]),
        ),
    ] {
        body["messages"][2]["content"][0]["content"] = content;
        if !refused(
            &driver,
            name,
            request(API, "/v1/messages", "", &body.to_string()),
        )
        .await
        {
            missed.push(name);
        }
    }
    assert!(missed.is_empty(), "{missed:?}");
}

#[tokio::test]
async fn discussing_collectors_and_similar_ordinary_fields_still_works() {
    let driver = permissive_model().await;
    for text in [
        "Review the device_check_token handler and explain Sift.",
        "Describe https://example.invalid/images/icon.gif?ui=dark&v=2",
        r#"{"a":2,"sync":{"n":"sample"}}"#,
        r#"{"context":{"keydown_count":4},"action":"test"}"#,
    ] {
        let body = json!({"model":"claude-sonnet-4-6","max_tokens":32,"messages":[{"role":"user","content":text}]});
        let trial = driver
            .run(true, request(API, "/v1/messages", "", &body.to_string()))
            .await
            .unwrap();
        assert!(
            trial.allowed && trial.started,
            "ordinary task blocked: {text}"
        );
    }
}

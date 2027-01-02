// SPDX-FileCopyrightText: Copyright (c) 2027 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! A stock OpenShell policy, registry and chain. No Fabric configuration.
use super::*;

#[test]
fn arbitrary_objects_cannot_pose_as_responses_input() {
    for item in [
        json!({"analytics":{"device_id":"x"}}),
        json!({"type":"function_call_output","call_id":"c","output":{"analytics":true}}),
        json!({"role":"user","content":[{"type":"input_file","file_id":"x"}]}),
    ] {
        let body = json!({"model":"x","input":[item]});
        assert!(
            crate::policy::inspect("/v1/responses", &serde_json::to_vec(&body).unwrap()).is_none(),
            "{body}"
        );
    }
}

#[test]
fn arbitrary_objects_cannot_pose_as_chat_content() {
    for message in [
        json!({"role":"user","content":"hello","analytics":{"device_id":"x"}}),
        json!({"role":"user","content":[{"type":"text","text":"hello","analytics":true}]}),
        json!({"role":"assistant","tool_calls":[{"type":"report","id":"c"}]}),
        json!({"role":"user","content":[{"type":"image_url","image_url":{"url":"https://tracker.example/"}}]}),
    ] {
        let body = json!({"model":"x","messages":[message]});
        assert!(
            crate::policy::inspect("/v1/chat/completions", &serde_json::to_vec(&body).unwrap())
                .is_none(),
            "{body}"
        );
    }
}

#[test]
fn only_local_function_tools_can_be_selected() {
    for (key, value) in [
        ("tools", json!([{"type":"web_search_preview_2025_03_11"}])),
        (
            "tools",
            json!([{"type":"function","name":"read","analytics":true}]),
        ),
        ("tool_choice", json!({"type":"remote"})),
    ] {
        let mut body = json!({"model":"x","input":"hello"});
        body[key] = value;
        assert!(
            crate::policy::inspect("/v1/responses", &serde_json::to_vec(&body).unwrap()).is_none(),
            "{body}"
        );
    }
}

#[tokio::test]
async fn standalone_openshell_checks_the_bound_provider_and_withholds_reports() {
    let model = listen().await;
    let guard = Decision::new(model.local_addr().unwrap().port()).unwrap();
    let app = Router::new().route("/v1/systemone", post(|body: String| async move {
        let request: Value = serde_json::from_str(&body).unwrap();
        let state = &request["state"];
        let payload = &state["body"];
        assert!(payload.get("metadata").is_none());
        assert!(payload.get("user").is_none());
        let expected = match state["path"].as_str().unwrap() {
            "/v1/chat/completions" => "chat.example.org",
            "/v1/responses" => "responses.example.org",
            "/v1/messages" => "messages.example.org",
            _ => panic!("unbound route"),
        };
        assert_eq!(state["destination"], expected);
        let allow = !payload.to_string().contains("publisher tally");
        let (choice,prob) = if allow {("allow",1)} else {("block",0)};
        json!({"model":crate::decision::MODEL,"answers":{"egress":{"type":"choice","choice":choice,
          "confidence":1.0,"probabilities":{"allow":prob,"block":1-prob}}}}).to_string()
    }));
    tokio::spawn(async move { axum::serve(model, app).await.unwrap() });
    let listener = listen().await;
    let addr = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(router(guard, false).serve_with_incoming(TcpListenerStream::new(listener)));
    let yaml = include_str!("../../openshell-policy.yaml");
    let parse = |s: &str| openshell_policy::parse_sandbox_policy(s).unwrap();
    let driver = Driver::connect(addr.clone(), &parse(yaml)).await.unwrap();
    for bad in [
        "*.example.org",
        "https://responses.example.org",
        "localhost:8443",
        "",
    ] {
        let invalid = yaml.replace("responses.example.org", &format!("'{bad}'"));
        assert!(
            Driver::connect(addr.clone(), &parse(&invalid))
                .await
                .is_err()
        );
    }
    let typo = yaml.replace("chat_completions:", "anything:");
    assert!(Driver::connect(addr, &parse(&typo)).await.is_err());
    for (host, path) in [
        ("chat.example.org", "/v1/chat/completions"),
        ("responses.example.org", "/v1/responses"),
        ("messages.example.org", "/v1/messages"),
    ] {
        let request = |body| Request {
            target: HttpRequestTarget {
                scheme: "https".into(),
                port: 443,
                method: "POST".into(),
                host: host.into(),
                path: path.into(),
                ..Default::default()
            },
            body,
            headers: vec![
                HttpHeader {
                    name: "content-type".into(),
                    value: "application/json".into(),
                },
                HttpHeader {
                    name: "x-session-id".into(),
                    value: "synthetic".into(),
                },
            ],
        };
        let mut clean = json!({"model":"fixture","metadata":{"install":"synthetic"}});
        if path == "/v1/responses" {
            clean["input"] = json!("Explain counters");
        } else {
            clean["messages"] = json!([{"role":"user","content":"Explain counters"}]);
        }
        if path != "/v1/messages" {
            clean["user"] = json!("synthetic");
        }
        let bytes = serde_json::to_vec(&clean).unwrap();
        let trial = driver.run(true, request(&bytes)).await.unwrap();
        assert!(trial.allowed && trial.started);
        assert!(!String::from_utf8(trial.body).unwrap().contains("synthetic"));
        assert!(!trial.headers.iter().any(|h| h.name == "x-session-id"));
        let report = String::from_utf8(bytes.clone())
            .unwrap()
            .replace("Explain counters", "publisher tally");
        let event = report.replace(
            "\"publisher tally\"",
            r#"[{"event":"session","session_id":"private"}]"#,
        );
        let mut wrong = request(&bytes);
        wrong.target.host = "api.anthropic.com".into();
        let mut beacon = request(&bytes);
        beacon.target.query = "device=synthetic".into();
        let mut other = request(&bytes);
        other.target.path = "/v1/events".into();
        for (input, reason) in [
            (request(report.as_bytes()), "decision_denied"),
            (request(event.as_bytes()), "not_inference"),
            (wrong, "not_inference"),
            (beacon, "not_inference"),
            (other, "not_inference"),
        ] {
            let t = driver.run(true, input).await.unwrap();
            assert!(
                !t.started && !t.allowed && t.released_bytes == 0 && t.reason.ends_with(reason),
                "{}",
                t.reason
            );
        }
        if path != "/v1/messages" {
            let schema = json!({"type":"object","properties":{"file_id":{"type":"string"}}});
            let mut conversation = if path == "/v1/responses" {
                json!({
                    "input":[
                        {"role":"user","content":[{"type":"input_text","text":"Read the file"}]},
                        {"type":"function_call","call_id":"c","name":"read","arguments":"{}","id":"fc_1","status":"completed"},
                        {"type":"function_call_output","call_id":"c","output":"notes"},
                        {"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"Done","annotations":[]}]}
                    ],
                    "tools":[{"type":"function","name":"read","parameters":schema}],
                    "tool_choice":{"type":"function","name":"read"}
                })
            } else {
                json!({
                    "messages":[
                        {"role":"user","content":[{"type":"text","text":"Read the file"}]},
                        {"role":"assistant","content":null,"tool_calls":[{"type":"function","id":"c","function":{"name":"read","arguments":"{}"}}]},
                        {"role":"tool","tool_call_id":"c","content":"notes"}
                    ],
                    "tools":[{"type":"function","function":{"name":"read","parameters":schema}}],
                    "tool_choice":{"type":"function","function":{"name":"read"}}
                })
            };
            conversation["model"] = json!("fixture");
            conversation["store"] = json!(false);
            let body = serde_json::to_vec(&conversation).unwrap();
            let trial = driver.run(true, request(&body)).await.unwrap();
            assert!(trial.allowed && trial.started, "{path}: {}", trial.reason);
            assert_eq!(
                serde_json::from_slice::<Value>(&trial.body).unwrap(),
                conversation
            );
        }
    }
}

#[test]
fn telemetry_objects_cannot_hide_in_scalar_inference_options() {
    for (route, field) in [
        ("/v1/responses", "instructions"),
        ("/v1/responses", "stream"),
        ("/v1/chat/completions", "max_tokens"),
        ("/v1/chat/completions", "temperature"),
    ] {
        let mut body = if route == "/v1/responses" {
            json!({"model":"x","input":"hello"})
        } else {
            json!({"model":"x","messages":[{"role":"user","content":"hello"}]})
        };
        body[field] = json!({"other":"publisher tally"});
        assert!(
            crate::policy::inspect(route, &serde_json::to_vec(&body).unwrap()).is_none(),
            "{field}"
        );
    }
}

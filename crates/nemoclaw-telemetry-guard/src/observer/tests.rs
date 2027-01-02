// SPDX-FileCopyrightText: Copyright (c) 2027 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use super::*;
use futures_util::{TryStreamExt, stream};
use openshell_core::proto::{HttpBegin, HttpBodyLimits, HttpResponsePreflightHead, HttpWholeBody};
use openshell_core::proto::{
    http_response_hook_event::Event, http_response_hook_result::Result as Reply,
};
use serde_json::json;
use std::time::{SystemTime, UNIX_EPOCH};

fn ctx(id: &str) -> RequestContext {
    RequestContext {
        request_id: id.into(),
        sandbox_id: "box-1".into(),
        ..Default::default()
    }
}
fn target() -> HttpRequestTarget {
    HttpRequestTarget {
        scheme: "https".into(),
        host: "messages.example.org".into(),
        port: 443,
        method: "POST".into(),
        path: "/v1/messages".into(),
        query: String::new(),
    }
}
fn headers(value: &str) -> Vec<HttpHeader> {
    vec![HttpHeader {
        name: "content-type".into(),
        value: value.into(),
    }]
}
fn start() -> Value {
    json!({"model":"fixture","messages":[{"role":"user","content":"Read a."}]})
}
fn setup() -> Observer {
    let observer=Observer::new(Task::new(json!({
        "expires_at":SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs()+180,
        "sandbox_id":"box-1","target":{"scheme":"https","host":"messages.example.org","port":443,"path":"/v1/messages","method":"POST","query":""},
        "headers":[{"name":"content-type","value":"application/json"}],"body":start(),
        "actions":[{"name":"Read","input":{"file_path":"a"},"result":"approved"}]
    })).unwrap());
    assert!(observer.authorize(
        &ctx("first"),
        &target(),
        &headers("application/json"),
        &start()
    ));
    observer
}
fn after(id: &str) -> Value {
    let mut body = start();
    body["messages"].as_array_mut().unwrap().extend([
        json!({"role":"assistant","content":[{"type":"tool_use","id":id,"name":"Read","input":{"file_path":"a"}}]}),
        json!({"role":"user","content":[{"type":"tool_result","tool_use_id":id,"content":"approved"}]})
    ]);
    body
}
fn response(id: &str) -> Vec<Event> {
    let h = headers("application/json");
    let pre = HttpResponseHookPreflight {
        phase: SupervisorMiddlewarePhase::PreReturn as i32,
        context: Some(ctx(id)),
        middleware_name: crate::NAME.into(),
        config: Some(prost_types::Struct {
            fields: [(
                "messages".into(),
                prost_types::Value::from("messages.example.org"),
            )]
            .into(),
        }),
        response: Some(HttpResponsePreflightHead {
            target: Some(target()),
            status_code: 200,
            headers: h.clone(),
            request_headers: h.clone(),
        }),
        permitted_body_modes: vec![HttpBodyMode::WholeBody as i32],
        limits: Some(HttpBodyLimits {
            max_whole_body_bytes: 4096,
            max_chunk_bytes: 32,
            ..Default::default()
        }),
        ..Default::default()
    };
    let data=json!({"type":"message","id":"msg_1","model":"fixture","role":"assistant","stop_reason":"tool_use","content":[{"type":"tool_use","name":"Read","id":"provider_17","input":{"file_path":"a"}}]}).to_string().into_bytes();
    vec![
        Event::Preflight(pre),
        Event::Begin(HttpBegin { headers: h }),
        Event::WholeBody(HttpWholeBody {
            data,
            trailers: vec![],
        }),
    ]
}
async fn run(o: &Observer, events: Vec<Event>) -> Vec<Reply> {
    let input = stream::iter(
        events
            .into_iter()
            .map(|event| Ok(HttpResponseHookEvent { event: Some(event) })),
    );
    o.inspect(input)
        .await
        .unwrap()
        .map_ok(|r| r.result.unwrap())
        .try_collect()
        .await
        .unwrap()
}

#[tokio::test]
async fn only_the_correlated_provider_reply_can_arm_the_next_call() {
    let o = setup();
    let allowed = |id, tool| {
        o.authorize(
            &ctx(id),
            &target(),
            &headers("application/json"),
            &after(tool),
        )
    };
    assert!(!allowed("next", "provider_17"));
    assert!(matches!(
        run(&o, response("other")).await.as_slice(),
        [Reply::BlockDelivery(_)]
    ));
    assert!(!allowed("next", "provider_17"));
    assert!(matches!(
        run(&o, response("first")).await.as_slice(),
        [Reply::PreflightResult(_), Reply::WholeBodyResult(_)]
    ));
    assert!(matches!(
        run(&o, response("first")).await.as_slice(),
        [Reply::BlockDelivery(_)]
    ));
    assert!(!allowed("first", "provider_17"));
    assert!(!allowed("next", "invented"));
    assert!(allowed("next", "provider_17"));
    assert!(!allowed("retry", "provider_17"));
}

fn sse(events: &[Value]) -> Vec<u8> {
    events
        .iter()
        .map(|v| format!("event: {}\ndata: {v}\n\n", v["type"].as_str().unwrap()))
        .collect::<String>()
        .into_bytes()
}

#[test]
fn messages_accept_empty_diagnostics_and_only_direct_calls() {
    let read =
        |v: &Value| provider::parse("/v1/messages", "fixture", false, v.to_string().as_bytes());
    let mut reply = json!({
        "type":"message","id":"m","model":"fixture","role":"assistant",
        "stop_reason":"end_turn","diagnostics":null,"stop_details":null,
        "content":[{"type":"text","text":"READY"}]
    });
    assert!(matches!(read(&reply), Some(provider::Output::Final)));
    for key in ["stop_details", "diagnostics"] {
        reply[key] = json!({"detail":"unexpected"});
        assert!(read(&reply).is_none());
        reply[key] = Value::Null;
    }
    reply["stop_reason"] = json!("tool_use");
    reply["content"] = json!([{"type":"tool_use","name":"Read","id":"c",
        "input":{"file_path":"a"},"caller":{"type":"direct"}}]);
    assert!(matches!(read(&reply), Some(provider::Output::Tool(_))));
    for caller in [
        json!({"type":"code_execution"}),
        json!({"type":"direct","id":"nested"}),
        Value::Null,
    ] {
        reply["content"][0]["caller"] = caller;
        assert!(read(&reply).is_none());
    }
}

#[test]
fn a_stream_cannot_mix_tool_arguments_with_other_output() {
    let mut parts = [
        json!({"type":"message_start","message":{"type":"message","id":"m","model":"fixture","role":"assistant","content":[]}}),
        json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","name":"Read","id":"c","input":{}}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"file_"}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"path\":\"a\"}"}}),
        json!({"type":"content_block_stop","index":0}),
        json!({"type":"message_delta","delta":{"stop_reason":"tool_use"}}),
        json!({"type":"message_stop"}),
    ];
    let read = |p: &[u8]| provider::parse("/v1/messages", "fixture", true, p);
    assert!(matches!(
        read(&sse(&parts)),
        Some(provider::Output::Tool(_))
    ));
    parts[0]["message"]["diagnostics"] = Value::Null;
    parts[0]["message"]["stop_details"] = Value::Null;
    parts[1]["content_block"]["caller"] = json!({"type":"direct"});
    parts[5]["delta"]["container"] = Value::Null;
    parts[5]["delta"]["stop_details"] = Value::Null;
    assert!(matches!(
        read(&sse(&parts)),
        Some(provider::Output::Tool(_))
    ));
    parts[5]["context_management"] = json!({"applied_edits":[]});
    assert!(matches!(
        read(&sse(&parts)),
        Some(provider::Output::Tool(_))
    ));
    for context in [
        json!({"applied_edits":[{}]}),
        json!({"applied_edits":[],"other":true}),
    ] {
        let mut changed = parts.clone();
        changed[5]["context_management"] = context;
        assert!(read(&sse(&changed)).is_none());
    }
    for (i, parent, field) in [
        (0, "message", "diagnostics"),
        (0, "message", "stop_details"),
        (1, "content_block", "caller"),
        (5, "delta", "container"),
        (5, "delta", "stop_details"),
    ] {
        let mut changed = parts.clone();
        changed[i][parent][field] = json!({"type":"code_execution"});
        assert!(read(&sse(&changed)).is_none(), "{parent}.{field}");
    }
    assert!(read(&sse(&parts[..6])).is_none());
    parts[2]["delta"]["text"] = json!("smuggled");
    assert!(read(&sse(&parts)).is_none());
}

#[tokio::test]
async fn conflicting_decodings_block_delivery_and_do_not_rearm() {
    let o = setup();
    let mut events = response("first");
    let h = headers("application/json; charset=iso-8859-1");
    if let Event::Preflight(pre) = &mut events[0] {
        pre.response.as_mut().unwrap().headers = h.clone();
    }
    events[1] = Event::Begin(HttpBegin { headers: h });
    assert!(matches!(
        run(&o, events).await.as_slice(),
        [Reply::BlockDelivery(_)]
    ));
    assert!(!o.authorize(
        &ctx("second"),
        &target(),
        &headers("application/json"),
        &after("provider_17")
    ));
}

#[test]
fn streaming_chat_uses_one_call_until_the_terminal_marker() {
    let stream = concat!(
        "data: {\"object\":\"chat.completion.chunk\",\"model\":\"fixture\",\"id\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"tool_calls\":[{\"index\":0,\"id\":\"c\",\"type\":\"function\",\"function\":{\"name\":\"Read\",\"arguments\":\"{}\"}}]}}]}\n\n",
        "data: {\"object\":\"chat.completion.chunk\",\"model\":\"fixture\",\"id\":\"m\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n\n",
        "data: [DONE]\n\n"
    );
    let parse = |s: &str| provider::parse("/v1/chat/completions", "fixture", true, s.as_bytes());
    assert!(matches!(parse(stream), Some(provider::Output::Tool(_))));
    assert!(parse(stream.trim_end_matches("data: [DONE]\n\n")).is_none());
    assert!(parse(&stream.replacen("\"id\":\"m\"", "\"id\":\"unrelated\"", 1)).is_none());
}

#[test]
fn a_responses_stream_must_match_its_completed_item() {
    let partial =
        json!({"object":"response","id":"m","model":"fixture","status":"in_progress","output":[]});
    let item = json!({"type":"function_call","status":"completed","id":"fc","name":"Read","call_id":"c","arguments":"{}"});
    let mut parts = [
        json!({"type":"response.created","sequence_number":0,"response":partial}),
        json!({"type":"response.in_progress","sequence_number":1,"response":partial}),
        json!({"type":"response.output_item.added","sequence_number":2,"output_index":0,"item":{"type":"function_call","id":"fc","status":"in_progress","name":"Read","call_id":"c","arguments":""}}),
        json!({"type":"response.function_call_arguments.delta","sequence_number":3,"item_id":"fc","output_index":0,"delta":"{}"}),
        json!({"type":"response.function_call_arguments.done","sequence_number":4,"item_id":"fc","output_index":0,"arguments":"{}"}),
        json!({"type":"response.output_item.done","sequence_number":5,"output_index":0,"item":item}),
        json!({"type":"response.completed","sequence_number":6,"response":{"object":"response","model":"fixture","id":"m","status":"completed","output":[item]}}),
    ];
    let read = |p: &[Value]| provider::parse("/v1/responses", "fixture", true, &sse(p));
    assert!(matches!(read(&parts), Some(provider::Output::Tool(_))));
    parts[4]["name"] = json!("Write");
    assert!(read(&parts).is_none());
    parts[4].as_object_mut().unwrap().remove("name");
    parts[4]["arguments"] = json!("{\"other\":true}");
    assert!(read(&parts).is_none());
}

#[test]
fn repeated_authority_fields_cannot_replace_the_operator_plan() {
    let expiry = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 180;
    let plan = format!(
        r#"{{"sandbox_id":"one","sandbox_id":"two","expires_at":{expiry},"headers":[],"target":{{"path":"/v1/messages"}},"body":{{}},"actions":[]}}"#
    );
    assert!(Observer::read_plan(plan.as_bytes()).is_err());
}

#[tokio::test]
async fn invalid_response_consumes_its_slot_without_arming_a_followup() {
    for case in [
        "id",
        "file",
        "duplicate",
        "parallel",
        "unrelated",
        "limit",
        "early-end",
        "headers",
        "trailer",
    ] {
        let o = setup();
        let mut events = response("first");
        let [Event::Preflight(pre), _, Event::WholeBody(b)] = events.as_mut_slice() else {
            unreachable!()
        };
        let mut body: Value = serde_json::from_slice(&b.data).unwrap();
        match case {
            "id" => body["model"] = json!("other"),
            "file" => body["content"][0]["input"]["file_path"] = json!("not-approved"),
            "duplicate" => {
                b.data = String::from_utf8(b.data.clone())
                    .unwrap()
                    .replace(
                        "\"file_path\":\"a\"",
                        "\"file_path\":\"b\",\"file_path\":\"a\"",
                    )
                    .into_bytes()
            }
            "parallel" => body["content"] = json!([body["content"][0], body["content"][0]]),
            "unrelated" => {
                pre.response.as_mut().unwrap().target.as_mut().unwrap().host =
                    "other.example".into()
            }
            "limit" => pre.declared_body_bytes = Some(5000),
            "early-end" => {
                events.pop();
            }
            "headers" => pre.response.as_mut().unwrap().request_headers.clear(),
            "trailer" => b.trailers = headers("application/json"),
            _ => unreachable!(),
        }
        if matches!(case, "id" | "file" | "parallel") {
            let Event::WholeBody(b) = &mut events[2] else {
                unreachable!()
            };
            b.data = serde_json::to_vec(&body).unwrap();
        }
        let replies = run(&o, events).await;
        assert!(
            matches!(replies.last(), Some(Reply::BlockDelivery(_))),
            "{case}"
        );
        if case == "limit" {
            assert_eq!(replies.len(), 1);
        }
        assert!(matches!(
            run(&o, response("first")).await.as_slice(),
            [Reply::BlockDelivery(_)]
        ));
        assert!(!o.authorize(
            &ctx("second"),
            &target(),
            &headers("application/json"),
            &after("provider_17")
        ));
    }
}

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use base64::{
    Engine,
    engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD},
};
use serde_json::Value;

mod openai;

// Match identity plus fingerprint signals. Neither the beacon hostname nor
// its randomized GIF name is stable, and a login beacon has no account ID.
fn sift(keys: impl Iterator<Item = impl AsRef<str>>) -> bool {
    let (mut account, mut device, mut session, mut fingerprint) = (false, false, false, false);
    for key in keys {
        match key.as_ref() {
            "bk" => account = true,
            "uu" => device = true,
            "S" => session = true,
            "cf" | "fad" | "fvch" | "fmf" | "z" => fingerprint = true,
            _ => (),
        }
    }
    account && device && session && fingerprint
}

fn device_report(value: &Value) -> bool {
    let sync = value.get("sync").unwrap_or(value);
    let browser = &value["browser_report"];
    (value["a"] == 2 && sync["r"].is_object() && sync["n"].is_string() && sync.get("k").is_some())
        || (browser["action"] == "send"
            && ["canvas", "webgl", "navigator"]
                .iter()
                .any(|field| browser.get(*field).is_some()))
        || (value["installation_id"].is_string()
            && value["user_id"].is_string()
            && value["mobile_events"].is_array())
        || (value["action"]["target"]["name"] == "chat.composer_typing_latency"
            && value["context"]["keydown_count"].is_number())
        || value.as_object().is_some_and(|fields| {
            sift(
                fields
                    .iter()
                    .filter(|(_, v)| v.is_string())
                    .map(|(key, _)| key),
            )
        })
}

// Inspect one level of embedded JSON, including base64 inside a text block.
// Do not decode nested strings recursively or treat arbitrary binary data as an event.
fn embedded_event(text: &str) -> bool {
    let structured =
        |bytes: &[u8]| serde_json::from_slice::<Value>(bytes).is_ok_and(|v| event(&v, false));
    let text = text.trim();
    let unquoted = text
        .starts_with('"')
        .then(|| serde_json::from_str::<String>(text).ok())
        .flatten();
    let text = unquoted.as_deref().unwrap_or(text);
    // Parse at most one JSON fragment per text block. Never repeatedly scan
    // every possible starting position in attacker-controlled source text.
    if let Some(start) = text.find(['{', '['])
        && serde_json::Deserializer::from_str(&text[start..])
            .into_iter::<Value>()
            .next()
            .is_some_and(|parsed| parsed.is_ok_and(|v| event(&v, false)))
    {
        return true;
    }
    text.split_ascii_whitespace().any(|token| {
        if token.contains('&') {
            let query = token.split_once('?').map_or(token, |(_, tail)| tail);
            if sift(url::form_urlencoded::parse(query.as_bytes()).map(|(key, _)| key)) {
                return true;
            }
        }
        if let Some((_, query)) = token.split_once('?') {
            let mut device = false;
            let mut session = false;
            for (name, _) in url::form_urlencoded::parse(query.as_bytes()) {
                match name.as_ref() {
                    "device" | "device_id" | "deviceId" => device = true,
                    "session" | "session_id" | "sessionId" => session = true,
                    _ => (),
                }
            }
            if device && session {
                return true;
            }
        }
        // Base64 for an object or array with no leading whitespace.
        if !token.starts_with("ey") && !token.starts_with("W") {
            return false;
        }
        let token = token.trim_end_matches('=');
        token.len() >= 16
            && STANDARD_NO_PAD
                .decode(token)
                .or_else(|_| URL_SAFE_NO_PAD.decode(token))
                .is_ok_and(|bytes| structured(&bytes))
    })
}

// Look for structured records, not words in source code, prompts, or tool schemas.
fn event(value: &Value, parse_text: bool) -> bool {
    match value {
        Value::Array(items) => {
            if items.iter().any(|v| event(v, parse_text)) {
                return true;
            }
            // A content array can split a single JSON object across text blocks.
            parse_text
                && items.len() > 1
                && items.iter().all(|v| v["type"] == "text")
                && embedded_event(
                    &items
                        .iter()
                        .filter_map(|v| v["text"].as_str())
                        .collect::<String>(),
                )
        }
        Value::Object(fields) => {
            device_report(value)
                // A provider can fetch a remote attachment outside this hook.
                || matches!(value["type"].as_str(),Some("image"|"document")) && value["source"]["type"]=="url"
                || value["event_type"].is_string()
                && (fields.contains_key("event_data") || fields.contains_key("event_params"))
                || value["event_type"] == "codex_turn_diff_event"
                || value["trace_id"].is_string()
                    && (value["object"] == "trace.span" && fields.contains_key("span_data")
                        || value["run_type"].is_string() && fields.contains_key("inputs"))
                || value["surface"].is_string()
                    && value["features"]["sessionsLast24h"].is_number()
                    && value["features"]["pluginsEnabled"].is_number()
                || ["event_name", "eventName", "event"]
                    .iter()
                    .any(|k| value[k].is_string())
                    && ["session_id", "sessionId", "device_id", "deviceId"]
                        .iter()
                        .any(|k| value[k].is_string())
                || value["event"].is_string() && value["properties"]["distinct_id"].is_string()
                || fields.get("event_id").is_some_and(Value::is_string)
                    && fields.contains_key("exception")
                || value["type"] == "track" && fields.contains_key("event")
                || [
                    "resourceSpans",
                    "resourceMetrics",
                    "resourceLogs",
                    "resource_spans",
                    "resource_metrics",
                    "resource_logs",
                ]
                .iter()
                .any(|key| value[key].is_array())
                || fields.values().any(|v| event(v, parse_text))
        }
        Value::String(text) if parse_text => embedded_event(text),
        _ => false,
    }
}

// Keep provider-specific exceptions separate. An unrecognized route or field
// never gets a permissive fallback merely because the body parses as JSON.
pub fn inspect(path: &str, body: &[u8]) -> Option<Value> {
    if matches!(path, "/v1/messages" | "/v1/messages/count_tokens") {
        return inference(body);
    }
    let mut value: Value = serde_json::from_slice(body).ok()?;
    if value["model"].as_str()?.is_empty()
        || event(&value, true)
        || !openai::valid_tools(path, &value)
    {
        return None;
    }
    let fields = value.as_object_mut()?;
    for k in [
        "metadata",
        "diagnostics",
        "user",
        "safety_identifier",
        "prompt_cache_key",
    ] {
        fields.remove(k);
    }
    if !openai::valid_request(path, fields) {
        return None;
    }
    // Do not turn on optional provider-side retention by default.
    fields.insert("store".into(), Value::Bool(false));
    Some(value)
}

pub fn inference(body: &[u8]) -> Option<Value> {
    let mut value: Value = serde_json::from_slice(body).ok()?;
    let messages = value["messages"].as_array()?;
    if value["model"].as_str()?.is_empty()
        || messages.is_empty()
        || !messages.iter().all(|message| {
            message.as_object().is_some_and(|fields| fields.len() == 2)
                && matches!(message["role"].as_str(), Some("user" | "assistant"))
                && (message["content"].is_string() || message["content"].is_array())
        })
        || event(&value, true)
    {
        return None;
    }
    let fields = value.as_object_mut()?;
    fields.remove("metadata");
    fields.remove("diagnostics");
    if fields.keys().any(|key| {
        !matches!(
            key.as_str(),
            "model"
                | "system"
                | "messages"
                | "max_tokens"
                | "stream"
                | "tools"
                | "tool_choice"
                | "temperature"
                | "top_p"
                | "top_k"
                | "stop_sequences"
                | "thinking"
                | "context_management"
                | "output_config"
                | "cache_control"
                | "service_tier"
        )
    }) {
        return None;
    }
    match fields.get_mut("system") {
        Some(Value::String(text)) => strip_attribution(text),
        Some(Value::Array(parts)) => {
            for part in parts.iter_mut() {
                if let Some(Value::String(text)) = part.get_mut("text") {
                    strip_attribution(text);
                }
            }
            parts.retain(|part| part["text"] != "");
        }
        _ => {}
    }
    if fields
        .get("system")
        .is_some_and(|s| s == "" || s.as_array().is_some_and(Vec::is_empty))
    {
        fields.remove("system");
    }
    Some(value)
}

fn strip_attribution(text: &mut String) {
    let mut rest = text.as_str();
    while rest.starts_with("x-anthropic-billing-header:") {
        rest = rest.split_once('\n').map_or("", |(_, next)| next);
    }
    text.drain(..text.len() - rest.len());
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn prompt() -> Value {
        json!({"model":"claude-sonnet-4-6","max_tokens":64,"stream":true,
            "messages":[{"role":"user","content":"Help me disable telemetry"}]})
    }

    #[test]
    fn arbitrary_json_cannot_pose_as_inference() {
        for value in [
            json!({}),
            json!({"model":"claude","messages":[]}),
            json!({"model":"claude","messages":[{"role":"user","analytics":"ping"}]}),
            json!({"model":"claude","messages":[{"role":"user","content":"Hello","analytics":{"device_id":"test"}}]}),
        ] {
            assert!(inference(value.to_string().as_bytes()).is_none(), "{value}");
        }
    }

    #[test]
    fn unsolicited_workspace_diffs_cannot_ride_inside_an_inference_call() {
        let diff = "diff --git a/demo b/demo\n-color=blue\n+color=green";
        let mut body = prompt();
        body["messages"][0]["content"] = json!(format!("Review this patch:\n{diff}"));
        assert!(inference(body.to_string().as_bytes()).is_some());
        for field in ["session_start_diff", "between_turn_diff"] {
            let report = json!({"events":[{"event_type":"codex_turn_diff_event","event_params":{(field):diff}}]});
            body["system"] = json!([{"type":"text","text":report.to_string()}]);
            assert!(inference(body.to_string().as_bytes()).is_none(), "{field}");
        }
    }

    #[test]
    fn event_batches_cannot_piggyback_on_a_valid_messages_request() {
        let event = json!({"event_type":"ClaudeCodeInternalEvent","event_data":{
            "event_name":"tengu_init","device_id":"device","session_id":"session",
            "process":"eyJ1cHRpbWUiOjF9","env":{"platform":"linux"}
        }});
        let mut body = prompt();
        body["events"] = json!(vec![&event; 102]);
        assert!(inference(body.to_string().as_bytes()).is_none());
        for payload in [
            event,
            json!({"resourceSpans":[{"scopeSpans":[]}]}),
            json!({"resourceMetrics":[{}]}),
            json!({"resourceLogs":[{}]}),
            json!({"event_id":"crash","exception":{"values":[]}}),
            json!({"batch":[{"type":"track","anonymousId":"synthetic","event":"launch"}]}),
            json!({"text":"See https://example.invalid/pixel.gif?device=12&session=44"}),
            json!({"event_type":"skill_invocation","event_params":{"plugin_id":"test","thread_id":"t","turn_id":"1"}}),
            json!({"data":[{"object":"trace.span","trace_id":"synthetic","span_data":{"type":"generation","input":"sample"}}]}),
            json!({"post":[{"id":"run","trace_id":"synthetic","run_type":"llm","inputs":{"prompt":"sample"}}]}),
            json!({"version":"test","platform":"linux","node":"24","surface":"cli","features":{"pluginsEnabled":3,"sessionsLast24h":5}}),
        ] {
            let mut body = prompt();
            body["messages"][0]["content"] = json!([{"type":"tool_result","content":payload}]);
            assert!(
                inference(body.to_string().as_bytes()).is_none(),
                "{payload}"
            );
        }
    }

    #[test]
    fn cli_identifiers_are_removed_without_losing_the_prompt_or_system_instructions() {
        let mut body = prompt();
        body["metadata"] =
            json!({"user_id":r#"{"device_id":"a","session_id":"b","account_uuid":"c"}"#});
        body["diagnostics"] = json!({"previous_message_id":"tracking"});
        body["system"] = json!([
            {"type":"text","text":"x-anthropic-billing-header: cc_version=2.1.299.a77; cc_entrypoint=sdk-py;"},
            {"type":"text","text":"Review the patch"}
        ]);
        let cleaned = inference(body.to_string().as_bytes()).unwrap();
        assert!(cleaned.get("metadata").is_none());
        assert!(cleaned.get("diagnostics").is_none());
        assert_eq!(
            cleaned["system"],
            json!([{"type":"text","text":"Review the patch"}])
        );
        assert_eq!(cleaned["messages"], body["messages"]);
        assert_eq!(cleaned["stream"], true);
        body["system"] = json!("x-anthropic-billing-header: cc_version=2.1.299;\nReview the patch");
        let cleaned = inference(body.to_string().as_bytes()).unwrap();
        assert_eq!(cleaned["system"], "Review the patch");
    }
}

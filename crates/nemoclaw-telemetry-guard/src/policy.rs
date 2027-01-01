// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use serde_json::Value;

// Look for structured records, not words in source code, prompts, or tool schemas.
fn event(value: &Value, parse_text: bool) -> bool {
    match value {
        Value::Array(items) => items.iter().any(|v| event(v, parse_text)),
        Value::Object(fields) => {
            fields.get("event_type").is_some_and(Value::is_string)
                && fields.contains_key("event_data")
                || fields.get("event_name").is_some_and(Value::is_string)
                    && (fields.contains_key("session_id") || fields.contains_key("device_id"))
                || fields.get("event_id").is_some_and(Value::is_string)
                    && fields.contains_key("exception")
                || value["type"] == "track" && fields.contains_key("event")
                || ["resourceSpans", "resourceMetrics", "resourceLogs"]
                    .iter()
                    .any(|key| value[key].is_array())
                || fields.values().any(|v| event(v, parse_text))
        }
        Value::String(text) if parse_text && text.trim_start().starts_with(['{', '[']) => {
            serde_json::from_str::<Value>(text).is_ok_and(|nested| event(&nested, false))
        }
        _ => false,
    }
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

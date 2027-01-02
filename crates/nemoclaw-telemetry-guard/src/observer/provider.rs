// SPDX-FileCopyrightText: Copyright (c) 2027 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Interpret one completed provider message. Never interpret ordinary text as a call.

use serde_json::Value;

mod events;
pub(super) mod strict;

pub(super) struct Call {
    pub id: String,
    pub name: String,
    pub input: Value,
}

pub(super) enum Output {
    Final,
    Tool(Call),
}

fn only(v: &Value, names: &[&str]) -> bool {
    v.as_object()
        .is_some_and(|m| m.keys().all(|k| names.contains(&k.as_str())))
}

// Do not approve a different numeric argument after floating-point conversion.
fn safe_numbers(v: &Value) -> bool {
    match v {
        Value::Number(n) => n
            .as_i64()
            .is_some_and(|x| x.unsigned_abs() <= 9_007_199_254_740_991),
        Value::Array(a) => a.iter().all(safe_numbers),
        Value::Object(m) => m.values().all(safe_numbers),
        _ => true,
    }
}

fn call(id: &Value, name: &Value, input: Value) -> Option<Output> {
    if !input.is_object() || !safe_numbers(&input) {
        return None;
    }
    Some(Output::Tool(Call {
        id: id.as_str()?.into(),
        name: name.as_str()?.into(),
        input,
    }))
}

fn json_arguments(s: &Value) -> Option<Value> {
    strict::parse(s.as_str()?.as_bytes())
}

fn identity(v: &Value, model: &str) -> bool {
    v["model"] == model && v["id"].as_str().is_some_and(|id| !id.is_empty()) && v["error"].is_null()
}

// Messages can include empty status fields even when the provider has no
// diagnostics. A populated field or an indirect caller needs its own review.
fn message_fields(v: &Value, names: &[&str], nullable: &[&str]) -> bool {
    v.as_object().is_some_and(|m| {
        m.iter().all(|(k, value)| {
            names.contains(&k.as_str()) || (value.is_null() && nullable.contains(&k.as_str()))
        })
    })
}

fn direct_tool(block: &Value) -> bool {
    only(block, &["type", "id", "name", "input", "caller"])
        && block
            .get("caller")
            .is_none_or(|caller| only(caller, &["type"]) && caller["type"] == "direct")
}

fn messages(v: &Value) -> Option<Output> {
    if v["type"] != "message"
        || v["role"] != "assistant"
        || !v["stop_sequence"].is_null()
        || !message_fields(
            v,
            &[
                "type",
                "role",
                "content",
                "stop_reason",
                "stop_sequence",
                "model",
                "id",
                "usage",
                "container",
                "context_management",
                "error",
            ],
            &["diagnostics", "stop_details"],
        )
    {
        return None;
    }
    let [block] = v["content"].as_array()?.as_slice() else {
        return None;
    };
    match v["stop_reason"].as_str()? {
        "tool_use" if block["type"] == "tool_use" && direct_tool(block) => {
            call(&block["id"], &block["name"], block["input"].clone())
        }
        "end_turn"
            if block["type"] == "text"
                && only(block, &["type", "text"])
                && block["text"].is_string() =>
        {
            Some(Output::Final)
        }
        _ => None,
    }
}

fn chat(v: &Value) -> Option<Output> {
    if v["object"] != "chat.completion" {
        return None;
    }
    let [choice] = v["choices"].as_array()?.as_slice() else {
        return None;
    };
    let m = &choice["message"];
    if choice["index"] != 0
        || !only(choice, &["index", "message", "finish_reason", "logprobs"])
        || !only(
            m,
            &["role", "content", "tool_calls", "refusal", "function_call"],
        )
        || m["role"] != "assistant"
        || !m["function_call"].is_null()
        || !m["refusal"].is_null()
    {
        return None;
    }
    match choice["finish_reason"].as_str()? {
        "stop" if m["content"].is_string() && m["tool_calls"].is_null() => Some(Output::Final),
        "tool_calls" if m.get("content").is_some_and(|c| c.is_null() || c == "") => {
            let [t] = m["tool_calls"].as_array()?.as_slice() else {
                return None;
            };
            let f = &t["function"];
            if t["type"] != "function"
                || !only(t, &["type", "index", "id", "function"])
                || !only(f, &["name", "arguments"])
                || t.get("index").is_some_and(|x| x != 0)
            {
                return None;
            }
            call(&t["id"], &f["name"], json_arguments(&f["arguments"])?)
        }
        _ => None,
    }
}

fn responses(v: &Value) -> Option<Output> {
    if v["object"] != "response" || v["status"] != "completed" || !v["incomplete_details"].is_null()
    {
        return None;
    }
    let [item] = v["output"].as_array()?.as_slice() else {
        return None;
    };
    if item.get("status").is_some_and(|x| x != "completed")
        || item
            .get("id")
            .is_some_and(|id| !id.as_str().is_some_and(|s| !s.is_empty()))
    {
        return None;
    }
    match item["type"].as_str()? {
        "function_call"
            if only(
                item,
                &["id", "type", "status", "call_id", "name", "arguments"],
            ) =>
        {
            call(
                &item["call_id"],
                &item["name"],
                json_arguments(&item["arguments"])?,
            )
        }
        "message"
            if only(item, &["type", "id", "status", "role", "content"])
                && item["role"] == "assistant"
                && item["content"].as_array().is_some_and(|a| {
                    !a.is_empty()
                        && a.iter().all(|c| {
                            only(c, &["type", "text", "annotations", "logprobs"])
                                && c["type"] == "output_text"
                                && c["text"].is_string()
                        })
                }) =>
        {
            Some(Output::Final)
        }
        _ => None,
    }
}

pub(super) fn parse(path: &str, model: &str, streaming: bool, bytes: &[u8]) -> Option<Output> {
    if streaming {
        return events::parse(path, model, bytes);
    }
    let value = strict::parse(bytes)?;
    if path == "/v1/messages/count_tokens" {
        return (only(&value, &["input_tokens"]) && value["input_tokens"].is_u64())
            .then_some(Output::Final);
    }
    if !identity(&value, model) {
        return None;
    }
    match path {
        "/v1/messages" => messages(&value),
        "/v1/chat/completions" => chat(&value),
        "/v1/responses" => responses(&value),
        _ => None,
    }
}

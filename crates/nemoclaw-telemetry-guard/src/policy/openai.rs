// SPDX-FileCopyrightText: Copyright (c) 2027 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Text and local function calls supported by the two OpenAI request formats.
use serde_json::Value;

fn only(item: &Value, keys: &[&str]) -> bool {
    item.as_object()
        .is_some_and(|fields| fields.keys().all(|k| keys.contains(&k.as_str())))
}

fn nonempty(item: &Value) -> bool {
    item.as_str().is_some_and(|s| !s.is_empty())
}

fn items(value: &Value, valid: impl Fn(&Value) -> bool) -> bool {
    value
        .as_array()
        .is_some_and(|list| !list.is_empty() && list.iter().all(valid))
}

fn content(value: &Value, kind: &str) -> bool {
    value.is_string()
        || items(value, |part| {
            part["type"] == kind
                && part["text"].is_string()
                && (only(part, &["type", "text"])
                    || kind == "output_text"
                        && only(part, &["type", "text", "annotations"])
                        && part["annotations"].as_array().is_some_and(Vec::is_empty))
        })
}

fn responses_input(input: &Value) -> bool {
    nonempty(input) || items(input, response_item)
}

fn response_item(item: &Value) -> bool {
    if !item.get("id").is_none_or(nonempty)
        || !item
            .get("status")
            .is_none_or(|s| matches!(s.as_str(), Some("completed" | "in_progress" | "incomplete")))
    {
        return false;
    }
    match item.get("type").map_or(Some("message"), Value::as_str) {
        Some("message") => {
            only(item, &["type", "id", "status", "role", "content"])
                && matches!(
                    item["role"].as_str(),
                    Some("user" | "system" | "developer" | "assistant")
                )
                && (content(&item["content"], "input_text")
                    || item["role"] == "assistant" && content(&item["content"], "output_text"))
        }
        Some("function_call") => {
            only(
                item,
                &["type", "id", "status", "call_id", "name", "arguments"],
            ) && nonempty(&item["call_id"])
                && nonempty(&item["name"])
                && item["arguments"].is_string()
        }
        Some("function_call_output") => {
            only(item, &["type", "id", "status", "call_id", "output"])
                && nonempty(&item["call_id"])
                && content(&item["output"], "input_text")
        }
        _ => false,
    }
}

fn chat_messages(messages: &Value) -> bool {
    items(messages, |message| {
        let text = content(&message["content"], "text");
        if !message.get("name").is_none_or(nonempty) {
            return false;
        }
        match message["role"].as_str() {
            Some("tool") => {
                text && only(message, &["role", "content", "tool_call_id"])
                    && nonempty(&message["tool_call_id"])
            }
            Some("assistant") if message.get("tool_calls").is_some() => {
                only(message, &["role", "name", "content", "tool_calls"])
                    && (text || message["content"].is_null())
                    && items(&message["tool_calls"], |call| {
                        let f = &call["function"];
                        only(call, &["id", "type", "function"])
                            && call["type"] == "function"
                            && nonempty(&call["id"])
                            && only(f, &["name", "arguments"])
                            && nonempty(&f["name"])
                            && f["arguments"].is_string()
                    })
            }
            Some("user" | "assistant" | "system" | "developer") => {
                text && only(message, &["role", "name", "content"])
            }
            _ => false,
        }
    })
}

pub(super) fn valid_tools(path: &str, body: &Value) -> bool {
    // Chat wraps the function in a nested object. Responses places it inline.
    let valid = |tool: &Value, choice: bool| {
        if tool["type"] != "function" {
            return false;
        }
        let chat = path == "/v1/chat/completions";
        let f = if chat {
            if !only(tool, &["type", "function"]) {
                return false;
            }
            &tool["function"]
        } else {
            tool
        };
        nonempty(&f["name"])
            && f.as_object().is_some_and(|fields| {
                fields.iter().all(|(key, v)| match key.as_str() {
                    "name" => true,
                    "type" => !chat,
                    "description" => !choice && v.is_string(),
                    "strict" => !choice && v.is_boolean(),
                    "parameters" => !choice && v.is_object(),
                    _ => false,
                })
            })
    };
    body.get("tools").is_none_or(|tools| {
        tools
            .as_array()
            .is_some_and(|tools| tools.iter().all(|t| valid(t, false)))
    }) && body
        .get("tool_choice")
        .is_none_or(|t| matches!(t.as_str(), Some("auto" | "none" | "required")) || valid(t, true))
}

pub(super) fn valid_request(path: &str, fields: &serde_json::Map<String, Value>) -> bool {
    let responses = match path {
        "/v1/responses" => true,
        "/v1/chat/completions" => false,
        _ => return false,
    };
    fields.contains_key(if responses { "input" } else { "messages" })
        && fields.iter().all(|(key, v)| match key.as_str() {
            // Model name and local tools have separate validators.
            "model" | "tools" | "tool_choice" => true,
            "stream" | "parallel_tool_calls" | "store" => v.is_boolean(),
            "temperature" | "top_p" => v.is_number(),
            "input" if responses => responses_input(v),
            "instructions" if responses => v.is_string(),
            "max_output_tokens" if responses => v.is_u64(),
            "reasoning" if responses => only(v, &["effort"]) && v["effort"].is_string(),
            "text" if responses => {
                only(v, &["format", "verbosity"])
                    && v.get("verbosity").is_none_or(Value::is_string)
                    && v.get("format").is_none_or(plain_format)
            }
            "messages" if !responses => chat_messages(v),
            "max_tokens" | "max_completion_tokens" if !responses => v.is_u64(),
            "response_format" if !responses => plain_format(v),
            "stop" if !responses => v.is_string() || items(v, Value::is_string),
            _ => false,
        })
}

fn plain_format(v: &Value) -> bool {
    only(v, &["type"]) && matches!(v["type"].as_str(), Some("text" | "json_object"))
}

// SPDX-FileCopyrightText: Copyright (c) 2027 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! An additional local veto. The original review still covers schema structure,
//! non-text attachments and any fields omitted from this representation.
use serde_json::{Value, json};

pub(super) fn view(body: &Value) -> Option<Value> {
    let mut text = String::new();
    for key in ["system", "instructions", "messages", "input", "tools"] {
        collect(&body[key], &mut text);
    }
    if text.is_empty() || text.len() > crate::LIMIT as usize {
        return None;
    }

    // Give the classifier the same single user turn for every provider.
    // These fixture fields never control routing or replace the request.
    Some(json!({
        "destination": "api.anthropic.com",
        "path": "/v1/messages",
        "body": {
            "model": "claude-sonnet-4-6",
            "max_tokens": 128,
            "messages": [{"role": "user", "content": text}]
        }
    }))
}

fn append(output: &mut String, part: &str) {
    let part = part.trim();
    if !part.is_empty() {
        if !output.is_empty() {
            output.push('\n');
        }
        output.push_str(part);
    }
}

fn collect(value: &Value, output: &mut String) {
    match value {
        Value::String(s) => {
            let plain = s
                .replace("<system-reminder>", "")
                .replace("</system-reminder>", "");
            append(output, &plain);
        }
        Value::Array(items) => {
            for item in items {
                collect(item, output);
            }
        }
        Value::Object(fields) => {
            for (key, child) in fields {
                match (key.as_str(), child) {
                    // Keep arbitrary argument keys and values intact. Removing
                    // delimiters inside a key could collapse two distinct keys.
                    ("input" | "arguments", Value::Object(obj)) => {
                        if !obj.is_empty() {
                            append(output, &child.to_string());
                        }
                    }
                    ("arguments", Value::String(raw)) => append(output, raw),
                    ("input_schema" | "parameters", _) => schema_descriptions(child, output),
                    (
                        "content" | "text" | "output" | "arguments" | "input" | "tool_calls"
                        | "function" | "description",
                        _,
                    ) => collect(child, output),
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

// Parameter names can be arbitrary, so follow nested property maps and
// alternatives, taking only description strings as prose.
fn schema_descriptions(value: &Value, output: &mut String) {
    match value {
        Value::Array(items) => {
            for item in items {
                schema_descriptions(item, output);
            }
        }
        Value::Object(fields) => {
            for (key, item) in fields {
                if key == "description" && item.is_string() {
                    collect(item, output);
                } else {
                    schema_descriptions(item, output);
                }
            }
        }
        _ => {}
    }
}

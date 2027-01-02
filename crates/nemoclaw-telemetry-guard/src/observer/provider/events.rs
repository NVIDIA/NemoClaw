// SPDX-FileCopyrightText: Copyright (c) 2027 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! A bounded subset of finite server-sent events with one complete provider output.
use super::{Output, call, direct_tool, identity, message_fields, only, strict};
use serde_json::Value;

struct Events<'a> {
    lines: std::str::Lines<'a>,
}
impl<'a> Events<'a> {
    fn next(&mut self) -> Option<(&'a str, Option<&'a str>)> {
        let (mut name, mut data) = (None, None);
        for line in self.lines.by_ref() {
            if line.is_empty() {
                if let Some(d) = data {
                    return Some((d, name));
                }
                if name.is_some() {
                    return None;
                }
                continue;
            }
            if line.contains('\r') {
                return None;
            }
            let (k, v) = line.split_once(':')?;
            let value = v.strip_prefix(' ').unwrap_or(v);
            match k {
                "event" if name.is_none() => name = Some(value),
                "data" if data.is_none() => data = Some(value),
                _ => return None,
            }
        }
        None
    }
    fn named(&mut self, allow_ping: bool) -> Option<Value> {
        loop {
            let (raw, name) = self.next()?;
            let v = strict::parse(raw.as_bytes())?;
            if v["type"].as_str()? != name? || !v["error"].is_null() {
                return None;
            }
            if !allow_ping || v["type"] != "ping" {
                return Some(v);
            }
            if !only(&v, &["type"]) {
                return None;
            }
        }
    }
    fn end(&mut self) -> bool {
        self.lines.by_ref().all(|s| s.is_empty())
    }
}
fn messages(events: &mut Events<'_>, model: &str) -> Option<Output> {
    let start = events.named(true)?;
    let msg = &start["message"];
    if !only(&start, &["type", "message"])
        || !msg["stop_reason"].is_null()
        || !msg["stop_sequence"].is_null()
        || !message_fields(
            msg,
            &[
                "id",
                "type",
                "role",
                "model",
                "content",
                "stop_reason",
                "stop_sequence",
                "usage",
                "container",
                "context_management",
            ],
            &["diagnostics", "stop_details"],
        )
        || start["type"] != "message_start"
        || !identity(msg, model)
        || msg["role"] != "assistant"
        || msg["type"] != "message"
        || !msg["content"].as_array()?.is_empty()
    {
        return None;
    }
    let open = events.named(true)?;
    if !only(&open, &["type", "index", "content_block"])
        || open["type"] != "content_block_start"
        || open["index"] != 0
    {
        return None;
    }
    let block = &open["content_block"];
    let tool = match block["type"].as_str()? {
        "tool_use" if direct_tool(block) && block["input"].as_object()?.is_empty() => true,
        "text" if only(block, &["type", "text"]) && block["text"].is_string() => false,
        _ => return None,
    };
    let mut args = String::new();
    loop {
        let v = events.named(true)?;
        if v["index"] != 0 {
            return None;
        }
        if v["type"] == "content_block_stop" && only(&v, &["type", "index"]) {
            break;
        }
        if v["type"] != "content_block_delta" || !only(&v, &["type", "index", "delta"]) {
            return None;
        }
        let d = &v["delta"];
        match d["type"].as_str()? {
            "input_json_delta" if tool && only(d, &["type", "partial_json"]) => {
                args.push_str(d["partial_json"].as_str()?)
            }
            "text_delta" if !tool && only(d, &["type", "text"]) && d["text"].is_string() => (),
            _ => return None,
        }
    }
    let stop = events.named(true)?;
    let done = events.named(true)?;
    if stop["type"] != "message_delta"
        || !only(&stop, &["type", "delta", "usage", "context_management"])
        || stop.get("context_management").is_some_and(|context| {
            !only(context, &["applied_edits"])
                || !context["applied_edits"]
                    .as_array()
                    .is_some_and(Vec::is_empty)
        })
        || !message_fields(
            &stop["delta"],
            &["stop_reason", "stop_sequence"],
            &["container", "stop_details"],
        )
        || !stop["delta"]["stop_sequence"].is_null()
        || done["type"] != "message_stop"
        || !only(&done, &["type"])
        || !events.end()
    {
        return None;
    }
    match stop["delta"]["stop_reason"].as_str()? {
        "tool_use" if tool => call(
            &block["id"],
            &block["name"],
            strict::parse(args.as_bytes())?,
        ),
        "end_turn" if !tool => Some(Output::Final),
        _ => None,
    }
}
pub(super) fn parse(path: &str, model: &str, bytes: &[u8]) -> Option<Output> {
    let mut events = Events {
        lines: std::str::from_utf8(bytes).ok()?.lines(),
    };
    match path {
        "/v1/messages" => messages(&mut events, model),
        "/v1/chat/completions" => chat(&mut events, model),
        "/v1/responses" => responses(&mut events, model),
        _ => None,
    }
}

// Chat sends a single indexed call, with the argument string split across chunks.
fn chat(events: &mut Events<'_>, model: &str) -> Option<Output> {
    let mut id = None;
    let mut function = None;
    let mut args = String::new();
    let mut text = false;
    let reason = loop {
        let (data, name) = events.next()?;
        if name.is_some() {
            return None;
        }
        let v = strict::parse(data.as_bytes())?;
        if !identity(&v, model) || v["object"] != "chat.completion.chunk" {
            return None;
        }
        let [choice] = v["choices"].as_array()?.as_slice() else {
            return None;
        };
        let d = &choice["delta"];
        if choice["index"] != 0
            || !only(choice, &["index", "delta", "finish_reason", "logprobs"])
            || !only(d, &["role", "content", "tool_calls"])
            || d.get("role").is_some_and(|r| r != "assistant")
        {
            return None;
        }
        if let Some(previous) = &id {
            if v["id"] != *previous {
                return None;
            }
        } else {
            if d["role"] != "assistant" {
                return None;
            }
            id = Some(v["id"].clone());
        }
        if !d["content"].is_null() {
            text |= !d["content"].as_str()?.is_empty();
        }
        if let Some(calls) = d.get("tool_calls") {
            let [t] = calls.as_array()?.as_slice() else {
                return None;
            };
            let f = &t["function"];
            if text || t["index"] != 0 {
                return None;
            }
            if function.is_none() {
                if t["type"] != "function"
                    || !only(t, &["id", "index", "type", "function"])
                    || !only(f, &["name", "arguments"])
                {
                    return None;
                }
                function = Some((t["id"].clone(), f["name"].clone()));
            } else if !only(t, &["index", "function"]) || !only(f, &["arguments"]) {
                return None;
            }
            args.push_str(f["arguments"].as_str()?);
        }
        if !choice["finish_reason"].is_null() {
            break choice["finish_reason"].as_str()?.to_owned();
        }
    };
    if events.next()? != ("[DONE]", None) || !events.end() {
        return None;
    }
    match (reason.as_str(), function) {
        ("stop", None) if text => Some(Output::Final),
        ("tool_calls", Some((id, name))) if !text => {
            call(&id, &name, strict::parse(args.as_bytes())?)
        }
        _ => None,
    }
}

// A Responses client may consume deltas, the completed item, or the final response.
// All three views must describe exactly the same output.
fn responses(events: &mut Events<'_>, model: &str) -> Option<Output> {
    let mut seq = 0_u64;
    let mut next = || {
        let event = events.named(false)?;
        if event["sequence_number"] != seq {
            return None;
        }
        seq += 1;
        Some(event)
    };
    let mut response_id = Value::Null;
    for kind in ["response.created", "response.in_progress"] {
        let event = next()?;
        let r = &event["response"];
        if event["type"] != kind
            || !only(&event, &["type", "sequence_number", "response"])
            || !identity(r, model)
            || r["object"] != "response"
            || r["status"] != "in_progress"
            || !r["incomplete_details"].is_null()
            || !r["output"].as_array()?.is_empty()
            || (!response_id.is_null() && r["id"] != response_id)
        {
            return None;
        }
        response_id = r["id"].clone();
    }
    let open = next()?;
    let mut item = open["item"].clone();
    if open["type"] != "response.output_item.added"
        || open["output_index"] != 0
        || !only(&open, &["type", "sequence_number", "item", "output_index"])
        || item["status"] != "in_progress"
        || item["id"].as_str()?.is_empty()
    {
        return None;
    }
    let tool = match item["type"].as_str()? {
        "function_call" if item["arguments"] == "" => true,
        "message" if item["content"].as_array()?.is_empty() => false,
        _ => return None,
    };
    let mut part = || {
        let event = next()?;
        if event["item_id"] != item["id"]
            || event["output_index"] != 0
            || (!tool && event["content_index"] != 0)
        {
            return None;
        }
        let fields: &[&str] = match (tool, event["type"].as_str()?) {
            (true, "response.function_call_arguments.delta") => &["delta", "obfuscation"],
            (true, "response.function_call_arguments.done")
                if event.get("name").is_none_or(|n| *n == item["name"]) =>
            {
                &["name", "arguments"]
            }
            (false, "response.content_part.added" | "response.content_part.done") => {
                &["content_index", "part"]
            }
            (false, "response.output_text.delta") => {
                &["content_index", "delta", "logprobs", "obfuscation"]
            }
            (false, "response.output_text.done") => &["content_index", "text", "logprobs"],
            _ => return None,
        };
        if !event.as_object()?.keys().all(|k| {
            matches!(
                k.as_str(),
                "type" | "item_id" | "sequence_number" | "output_index"
            ) || fields.contains(&k.as_str())
        }) {
            return None;
        }
        Some(event)
    };
    let mut content = Value::Null;
    if !tool {
        let e = part()?;
        if e["type"] != "response.content_part.added"
            || e["part"]["type"] != "output_text"
            || e["part"]["text"] != ""
        {
            return None;
        }
        content = e["part"].clone();
    }
    let mut value = String::new();
    loop {
        let e = part()?;
        match (tool, e["type"].as_str()?) {
            (true, "response.function_call_arguments.delta")
            | (false, "response.output_text.delta") => {
                value.push_str(e["delta"].as_str()?);
            }
            (true, "response.function_call_arguments.done") if e["arguments"] == value => break,
            (false, "response.output_text.done") if e["text"] == value => break,
            _ => return None,
        }
    }
    if tool {
        item["arguments"] = Value::String(value);
    } else {
        content["text"] = Value::String(value);
        let end = part()?;
        if end["type"] != "response.content_part.done" || end["part"] != content {
            return None;
        }
        item["content"] = Value::Array(vec![content]);
    }
    item["status"] = Value::String("completed".into());
    let end = next()?;
    let done = next()?;
    let r = &done["response"];
    if end["type"] != "response.output_item.done"
        || end["item"] != item
        || end["output_index"] != 0
        || !only(&end, &["type", "sequence_number", "output_index", "item"])
        || done["type"] != "response.completed"
        || !only(&done, &["type", "sequence_number", "response"])
        || !events.end()
        || !identity(r, model)
        || r["id"] != response_id
        || r["output"].as_array()?.as_slice() != [item]
    {
        return None;
    }
    super::responses(r)
}

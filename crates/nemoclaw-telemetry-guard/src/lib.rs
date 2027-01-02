// SPDX-FileCopyrightText: Copyright (c) 2027 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Only the operator and the trusted provider observer can extend the expected request.

#![cfg(unix)]

use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::time::Instant;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    expires_at: u64,
    sandbox_id: String,
    target: Value,
    headers: Vec<Value>,
    body: Value,
    actions: Vec<Action>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Action {
    name: String,
    input: Value,
    result: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Observation {
    turn: String,
    id: String,
    name: String,
    input: Value,
}

pub struct Task {
    expected: Value,
    actions: Vec<Action>,
    ids: HashSet<String>,
    turn: Option<String>,
    expires: SystemTime,
    pub deadline: Instant,
}

// Include the serialized number representation, including the sign of zero.
fn same(a: &Value, b: &Value) -> bool {
    serde_json::to_vec(a).is_ok_and(|bytes| serde_json::to_vec(b).is_ok_and(|other| bytes == other))
}

impl Task {
    pub fn new(plan: Value) -> Option<Self> {
        if !plan.is_object() || !plan["actions"].as_array()?.iter().all(Value::is_object) {
            return None;
        }
        let p: Plan = serde_json::from_value(plan).ok()?;
        let expires = UNIX_EPOCH.checked_add(Duration::from_secs(p.expires_at))?;
        let ttl = expires.duration_since(SystemTime::now()).ok()?;
        if ttl.is_zero()
            || ttl > Duration::from_secs(900)
            || p.sandbox_id.trim().is_empty()
            || p.actions.len() > 32
            || !p.body.is_object()
        {
            return None;
        }
        for (i, a) in p.actions.iter().enumerate() {
            if a.name.is_empty()
                || !a.input.is_object()
                || p.actions[..i]
                    .iter()
                    .any(|b| a.name == b.name && same(&a.input, &b.input))
            {
                return None;
            }
        }
        let purpose = match p.target["path"].as_str()? {
            "/v1/messages/count_tokens" => "count_tokens",
            "/v1/messages" | "/v1/responses" | "/v1/chat/completions" => "inference",
            _ => return None,
        };
        if !p.actions.is_empty() {
            let field = if p.target["path"] == "/v1/responses" {
                "input"
            } else {
                "messages"
            };
            let [start] = p.body[field].as_array()?.as_slice() else {
                return None;
            };
            let content = &start["content"];
            if purpose == "count_tokens"
                || start["role"] != "user"
                || !(content.is_string()
                    || content.as_array().is_some_and(|items| {
                        !items.is_empty()
                            && items.iter().all(|v| {
                                matches!(v["type"].as_str(), Some("text" | "input_text"))
                                    && v["text"].is_string()
                            })
                    }))
            {
                return None;
            }
        }
        let expected = json!({"version":1,"challenge":"","sandbox_id":p.sandbox_id,"purpose":purpose,
            "target":p.target,"headers":p.headers,"body":p.body});
        Some(Self {
            expected,
            actions: p.actions,
            ids: HashSet::new(),
            turn: None,
            expires,
            deadline: Instant::now() + ttl,
        })
    }

    pub fn turn(&self) -> Option<&str> {
        self.turn.as_deref()
    }

    pub fn complete(&self) -> bool {
        self.turn.is_some() && self.actions.is_empty()
    }

    pub fn live(&self) -> bool {
        SystemTime::now() < self.expires && Instant::now() < self.deadline
    }

    pub fn arm(&mut self, event: Value) -> Option<()> {
        if !event.is_object() {
            return None;
        }
        let call: Observation = serde_json::from_value(event).ok()?;
        if self.turn.as_deref()? != call.turn
            || !self.live()
            || call.id.is_empty()
            || call.id.len() > 128
            || !call
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            || self.ids.contains(&call.id)
        {
            return None;
        }
        let index = self
            .actions
            .iter()
            .position(|a| a.name == call.name && same(&a.input, &call.input))?;
        let action = self.actions.swap_remove(index);
        let path = self.expected["target"]["path"].as_str()?.to_owned();
        extend(&mut self.expected["body"], &path, &call.id, action)?;
        self.ids.insert(call.id);
        self.turn = None;
        Some(())
    }

    pub fn approve(&mut self, wire: &[u8]) -> Option<String> {
        #[derive(Deserialize)]
        struct Envelope {
            challenge: String,
        }
        let code = serde_json::from_slice::<Envelope>(wire).ok()?.challenge;
        if self.turn.is_some()
            || code.len() != 32
            || !code
                .bytes()
                .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
        {
            return None;
        }
        // Re-parsing a candidate number can round it into an approved value.
        // Compare the guard's compact envelope directly to our own reconstruction.
        self.expected["challenge"] = json!(code);
        if serde_json::to_vec(&self.expected).ok()? != wire || !self.live() {
            return None;
        }
        // Spend before the socket write. Only a successful write publishes the next
        // turn token to the trusted controller. Never accept a pre-queued observation.
        let mut nonce = [0_u8; 16];
        getrandom::fill(&mut nonce).ok()?;
        self.turn = Some(format!("{:032x}", u128::from_be_bytes(nonce)));
        Some(code)
    }
}

fn extend(body: &mut Value, path: &str, id: &str, action: Action) -> Option<()> {
    let Action {
        name,
        input,
        result,
    } = action;
    match path {
        "/v1/messages" | "/v1/messages/count_tokens" => {
            let messages = body.get_mut("messages")?.as_array_mut()?;
            let mut reply = json!({"type":"tool_result","tool_use_id":id,"content":result});
            // Claude Code moves the ephemeral marker to the newest content block.
            if let Some(last) = messages.last_mut()?.get_mut("content")?.as_array_mut()
                && let Some(block) = last.last_mut()?.as_object_mut()
                && block.get("cache_control") == Some(&json!({"type":"ephemeral"}))
            {
                reply["cache_control"] = block.remove("cache_control")?;
            }
            messages.push(json!({"role":"assistant","content":[{"type":"tool_use","id":id,"name":name,"input":input}]}));
            messages.push(json!({"role":"user","content":[reply]}));
        }
        "/v1/responses" => {
            let items = body.get_mut("input")?.as_array_mut()?;
            items.push(json!({"type":"function_call","call_id":id,"name":name,"arguments":input.to_string()}));
            items.push(json!({"type":"function_call_output","call_id":id,"output":result}));
        }
        "/v1/chat/completions" => {
            let messages = body.get_mut("messages")?.as_array_mut()?;
            messages.push(
                json!({"role":"assistant","content":null,"tool_calls":[{"type":"function","id":id,
                "function":{"name":name,"arguments":input.to_string()}}]}),
            );
            messages.push(json!({"role":"tool","tool_call_id":id,"content":result}));
        }
        _ => return None,
    }
    Some(())
}

#[cfg(test)]
mod tests;

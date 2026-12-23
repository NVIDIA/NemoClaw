// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use nemoclaw_authoring::{
    JourneyQuestion, JourneyQuestionKind, ManagedServiceKind, ProviderPreset, managed_model_entry,
};
use serde::Deserialize;
use serde_json::Value;
use std::{collections::BTreeMap, sync::OnceLock};

#[derive(Default, Deserialize)]
struct Text {
    #[serde(default)]
    questions: BTreeMap<String, QuestionText>,
    #[serde(default)]
    choices: BTreeMap<String, BTreeMap<String, String>>,
}

#[derive(Default, Deserialize)]
struct QuestionText {
    title: Option<String>,
    description: Option<String>,
    /// The short name of the step on the rail of answers.
    step: Option<String>,
}

/// Friendly text for questions and choices from `text.json`, keyed by
/// question ID with `*` standing for array indices, sandbox, service, and
/// inference provider names, and adapter IDs. Entries
/// override the titles and descriptions advertised by the SDK and Fabric
/// schemas. Describe Fabric adapter and model settings in the Fabric adapter
/// descriptors instead, so every client receives the same text.
fn text() -> &'static Text {
    static TEXT: OnceLock<Text> = OnceLock::new();
    TEXT.get_or_init(|| {
        serde_json::from_str(include_str!("text.json")).expect("valid TUI text map")
    })
}

/// Map keys for a question ID, most specific first: the ID itself, then with
/// array indices, sandbox, service, and inference provider names, and a
/// service's environment variable and a Route's annotation names replaced by
/// `*`, then also the
/// adapter ID.
fn keys(id: &str) -> [String; 3] {
    let parts = id.split('/').collect::<Vec<_>>();
    let indices = parts
        .iter()
        .enumerate()
        .map(|(index, part)| {
            let named = index > 0
                && matches!(
                    parts[index - 1],
                    "sandboxes" | "services" | "inferenceProviders"
                );
            let variable =
                index > 2 && parts[index - 1] == "environment" && parts[index - 3] == "services";
            let annotation =
                index > 1 && parts[index - 1] == "annotations" && parts[index - 2] == "route";
            if named
                || variable
                || annotation
                || (!part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
            {
                "*"
            } else {
                part
            }
        })
        .collect::<Vec<_>>()
        .join("/");
    let adapter = match indices
        .strip_prefix("adapter:")
        .and_then(|rest| rest.split_once(':'))
    {
        Some((_, pointer)) => format!("adapter:*:{pointer}"),
        None => indices.clone(),
    };
    [id.to_owned(), indices, adapter]
}

fn question_text(id: &str) -> Option<&'static QuestionText> {
    keys(id).iter().find_map(|key| text().questions.get(key))
}

/// Map text first, then the schema's title, then a label derived from the ID.
pub(super) fn title(question: &JourneyQuestion) -> String {
    question_text(question.id())
        .and_then(|text| text.title.clone())
        .or_else(|| question.title().map(str::to_owned))
        .unwrap_or_else(|| label(question))
}

/// The step's short name on the rail of answers: map text first, then a
/// title that already reads as a short label, then a label from the ID.
pub(super) fn step(question: &JourneyQuestion) -> String {
    if let Some(step) = question_text(question.id()).and_then(|text| text.step.clone()) {
        return step;
    }
    let title = title(question);
    if title.chars().count() <= 24 && !title.ends_with('?') {
        title
    } else {
        label(question)
    }
}

/// Canonical short step label for a configuration or journey question ID,
/// read from `text.json` so the progressive rail and review summary share
/// one source of truth.
pub(super) fn step_for_id(id: &str) -> String {
    question_text(id)
        .and_then(|text| text.step.clone())
        .unwrap_or_else(|| readable(id))
}

/// Map text first, then the schema's description.
pub(super) fn description(question: &JourneyQuestion) -> Option<String> {
    if keys(question.id())[1] == "/spec/sandboxes/*/image/ref" {
        return Some(format!(
            "The container image that runs your agent inside the sandbox. Choose a local or release image, or build one from source: {}",
            nemoclaw_sdk::documentation_url(nemoclaw_authoring::BUILD_AGENT_IMAGES),
        ));
    }
    // A model question with no suggestions, as for an endpoint without a
    // catalog, can only take a typed ID.
    if keys(question.id())[1] == "/spec/sandboxes/*/agent/inference/routes/*/overrides/model"
        && question.choices().is_empty()
    {
        return Some("Enter a model ID that your provider serves.".into());
    }
    question_text(question.id())
        .and_then(|text| text.description.clone())
        .or_else(|| question.description().map(str::to_owned))
}

pub(super) fn choice(question: &JourneyQuestion, value: &Value) -> String {
    let mapped = value.as_str().and_then(|value| {
        keys(question.id())
            .iter()
            .find_map(|key| text().choices.get(key)?.get(value).cloned())
    });
    mapped
        .or_else(|| {
            (question.id() == "inference:preset")
                .then(|| {
                    let id = value.as_str()?;
                    ProviderPreset::from_id(id)
                        .map(|preset| preset.label().to_owned())
                        .or_else(|| {
                            ManagedServiceKind::from_preset_id(id)
                                .map(|kind| kind.label().to_owned())
                        })
                })
                .flatten()
        })
        .or_else(|| {
            (question.id() == "inference:managed_model")
                .then(|| managed_model_entry(value.as_str()?).map(|entry| entry.label.to_owned()))
                .flatten()
        })
        .unwrap_or_else(|| display_value(value))
}

/// A field's value as its mapped choice label, else as written.
pub(super) fn field_value(id: &str, value: &Value) -> String {
    value
        .as_str()
        .and_then(|value| {
            keys(id)
                .iter()
                .find_map(|key| text().choices.get(key)?.get(value).cloned())
        })
        .unwrap_or_else(|| display_value(value))
}

/// NemoClaw-owned questions need a title and description from the map or
/// schema. Fabric adapter and model settings are described upstream.
#[cfg(test)]
pub(super) fn missing_text(question: &JourneyQuestion) -> Option<&'static str> {
    let id = question.id();
    if id.starts_with("adapter:") || id.starts_with("model:") || id.starts_with("workflow:") {
        return None;
    }
    if question_text(id)
        .and_then(|text| text.title.as_ref())
        .is_none()
        && question.title().is_none()
    {
        Some("title")
    } else if description(question).is_none() {
        Some("description")
    } else {
        None
    }
}

pub(super) fn display_value(value: &Value) -> String {
    value
        .as_str()
        .map_or_else(|| value.to_string(), str::to_owned)
}

pub(super) fn label(question: &JourneyQuestion) -> String {
    let id = question.id();
    if id.starts_with("adapter:") && id.ends_with(':') {
        return "Adapter settings".into();
    }
    if question.kind() == JourneyQuestionKind::StructuralForm {
        return format!(
            "Choose {} form",
            id.rsplit('/').next().unwrap_or("configuration")
        );
    }
    readable(id)
}

/// `adapter:x:/interfaces/dashboard/port` reads as "Dashboard: port".
pub(super) fn readable(id: &str) -> String {
    let pointer = id.rsplit_once(':').map_or(id, |(_, pointer)| pointer);
    let mut parts = pointer
        .split('/')
        .filter(|part| !part.is_empty() && !part.bytes().all(|byte| byte.is_ascii_digit()))
        .map(words);
    let last = parts.next_back().unwrap_or_else(|| words(id));
    match parts.next_back() {
        Some(parent) if !matches!(parent.as_str(), "Spec" | "Settings") => {
            acronyms(&format!("{parent}: {}", last.to_lowercase()))
        }
        _ => last,
    }
}

/// Keep acronyms upper case: "Cli" and "base url" read as "CLI" and "base URL".
fn acronyms(text: &str) -> String {
    text.split(' ')
        .map(|word| {
            if matches!(
                word.to_lowercase().as_str(),
                "api"
                    | "cidr"
                    | "cli"
                    | "cpu"
                    | "gpu"
                    | "id"
                    | "ipc"
                    | "kv"
                    | "sdk"
                    | "tui"
                    | "url"
                    | "usd"
            ) {
                word.to_uppercase()
            } else {
                word.to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// `timeout_seconds` and `networkCIDR` become "Timeout seconds" and "Network CIDR".
fn words(part: &str) -> String {
    let mut text = String::new();
    let mut previous_lower = false;
    for character in part.chars() {
        if matches!(character, '_' | '-') {
            text.push(' ');
            previous_lower = false;
            continue;
        }
        if character.is_uppercase() && previous_lower {
            text.push(' ');
        }
        previous_lower = character.is_lowercase();
        text.push(character);
    }
    let mut characters = text.chars();
    acronyms(
        &characters
            .next()
            .map(|first| first.to_uppercase().chain(characters).collect::<String>())
            .unwrap_or_default(),
    )
}

/// The managed service a question belongs to, shown under its title.
pub(super) fn service(question: &JourneyQuestion) -> Option<&str> {
    question
        .id()
        .strip_prefix("/spec/services/")?
        .split('/')
        .next()
}

// External labels stay unchanged in authored values; escape them only for the terminal.
pub(super) fn terminal_text(value: &str) -> String {
    value
        .chars()
        .flat_map(|character| {
            if character.is_control()
                || matches!(character, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
            {
                character.escape_default().collect::<Vec<_>>()
            } else {
                vec![character]
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{keys, readable};

    #[test]
    fn map_keys_generalize_indices_names_environment_variables_and_adapters() {
        assert_eq!(
            keys("/spec/sandboxes/assistant/agent/inference/routes/1/name")[1],
            "/spec/sandboxes/*/agent/inference/routes/*/name"
        );
        assert_eq!(
            keys("/spec/services/qwen/serving/port")[1],
            "/spec/services/*/serving/port"
        );
        assert_eq!(
            keys("/spec/services/application/environment/APP_PORT")[1],
            "/spec/services/*/environment/*"
        );
        assert_eq!(
            keys("/spec/inferenceProviders/nvidia-prod/api")[1],
            "/spec/inferenceProviders/*/api"
        );
        assert_eq!(
            keys("adapter:nvidia.fabric.openclaw:/native_config/cron")[2],
            "adapter:*:/native_config/cron"
        );
    }

    #[test]
    fn generated_titles_are_readable() {
        assert_eq!(readable("adapter:x:/timeout_seconds"), "Timeout seconds");
        assert_eq!(
            readable("adapter:x:/interfaces/dashboard/port"),
            "Dashboard: port"
        );
        assert_eq!(readable("adapter:x:/base_url"), "Base URL");
        assert_eq!(readable("adapter:x:/cli"), "CLI");
        assert_eq!(
            readable("/spec/gateway/target/docker/networkCIDR"),
            "Docker: network CIDR"
        );
    }
}

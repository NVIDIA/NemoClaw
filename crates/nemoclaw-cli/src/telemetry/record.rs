// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! The 6.0 record as Rust types. The JSON schema is generated from these
//! types, so the code and the schema cannot drift. Schema 6.0 lists no values:
//! a field NemoClaw names itself is an enum here, and a field read from the
//! machine or the configuration is text sent as read, lowercased and cut to
//! [`MAX_WORD`] characters.

use schemars::{JsonSchema, Schema, SchemaGenerator, json_schema};
use serde::Serialize;
use std::collections::BTreeSet;

/// The longest text value the schema takes, other than a harness or model name.
pub const MAX_WORD: usize = 128;

/// A lowercase random UUID (v4), or `unknown` when the install ID file cannot be written.
pub const INSTALL_ID_PATTERN: &str =
    "^(?:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|unknown)$";
/// Empty, or `qa-<run>:<case>:attempt-<n>`, the rule NemoClaw v0 uses.
pub const TEST_LABEL_PATTERN: &str =
    "^(?:|qa-[a-z0-9][a-z0-9-]{0,31}:[a-z0-9][a-z0-9-]{0,39}:attempt-[1-9][0-9]{0,2})$";

/// Whether `value` matches one of the patterns above.
pub fn matches(pattern: &str, value: &str) -> bool {
    regex::Regex::new(pattern).is_ok_and(|regex| regex.is_match(value))
}

/// A value as read: trimmed, lowercased, and cut to [`MAX_WORD`] characters,
/// or `None` when nothing is left.
pub fn as_read(value: &str) -> Option<String> {
    let value: String = value.trim().to_lowercase().chars().take(MAX_WORD).collect();
    let value = value.trim_end().to_string();
    (!value.is_empty()).then_some(value)
}

/// The schema of one value: any text up to [`MAX_WORD`] characters.
fn open_word(_: &mut SchemaGenerator) -> Schema {
    json_schema!({"type": "string", "maxLength": MAX_WORD})
}

/// One finished `apply`, `destroy`, or configuration-writing `onboard`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(deny_unknown_fields, title = "nemoclaw_deployment_finished")]
pub struct Record {
    #[schemars(schema_with = "open_word")]
    pub nvidia_source: NvidiaSource,
    #[schemars(schema_with = "open_word")]
    pub install_id: String,
    pub first_run: bool,
    #[schemars(schema_with = "open_word")]
    pub test_label: String,
    #[schemars(schema_with = "open_word")]
    pub build_kind: BuildKind,
    #[schemars(schema_with = "open_word")]
    pub version: String,
    #[schemars(schema_with = "open_word")]
    pub previous_version: String,
    #[schemars(schema_with = "open_word")]
    pub operation: Operation,
    #[schemars(schema_with = "open_word")]
    pub outcome: Outcome,
    #[schemars(schema_with = "open_word")]
    pub effect: Effect,
    #[schemars(schema_with = "open_word")]
    pub failure_stage: FailureStage,
    pub duration_ms: u64,
    #[schemars(schema_with = "open_word")]
    pub os: String,
    #[schemars(schema_with = "open_word")]
    pub arch: String,
    #[schemars(schema_with = "open_word")]
    pub host_context: HostContext,
    #[schemars(schema_with = "open_word")]
    pub deployment_source: String,
    #[schemars(schema_with = "open_word")]
    pub cloud: String,
    #[schemars(schema_with = "open_word")]
    pub hardware: String,
    /// A set, so the list is sent sorted with no duplicates.
    #[schemars(inner(length(max = 64)))]
    pub harnesses: BTreeSet<String>,
    #[schemars(inner(length(max = 64)))]
    pub models: BTreeSet<String>,
    #[schemars(inner(length(max = 128)))]
    pub inference_hosts: BTreeSet<String>,
    #[schemars(schema_with = "open_word")]
    pub compute_driver: ComputeDriver,
    pub sandbox_count: u64,
    pub agent_count: u64,
    #[schemars(schema_with = "open_word")]
    pub web_search: String,
    pub mcp_configured: bool,
}

/// Declares the words NemoClaw names itself. Variants are in the order the
/// words sort, so a set of them is sent sorted.
macro_rules! words {
    ($name:ident { $($variant:ident = $word:literal),+ $(,)? }) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, JsonSchema)]
        pub enum $name {
            $(#[serde(rename = $word)] $variant),+
        }
    };
}

words!(NvidiaSource { Nemoclaw = "nemoclaw" });
words!(BuildKind { Dev = "dev", Other = "other", Release = "release" });
words!(Operation { Apply = "apply", Destroy = "destroy", Onboard = "onboard", Other = "other" });
words!(Outcome { Cancelled = "cancelled", Failed = "failed", Other = "other", Succeeded = "succeeded" });
words!(Effect {
    Authored = "authored",
    Initial = "initial",
    None = "none",
    Other = "other",
    Teardown = "teardown",
    Update = "update",
});
words!(FailureStage {
    Apply = "apply",
    Destroy = "destroy",
    Finish = "finish",
    Initialize = "initialize",
    None = "none",
    Other = "other",
    Plan = "plan",
    Validate = "validate",
});
words!(HostContext { Native = "native", Other = "other", Unknown = "unknown", Wsl = "wsl" });
words!(ComputeDriver {
    Docker = "docker",
    Kubernetes = "kubernetes",
    Openshift = "openshift",
    Other = "other",
    Podman = "podman",
    Unknown = "unknown",
});

/// The record's `version` and `buildKind` from the bundle version stamp.
pub fn build() -> (&'static str, BuildKind) {
    build_of(option_env!("NEMOCLAW_BUNDLE_VERSION"))
}

/// The rule of `build_kind` in `nemoclaw-build`: a pre-release part (a `-`
/// before any `+`) is `dev`. A build without a stamp is `dev` too.
fn build_of(stamp: Option<&'static str>) -> (&'static str, BuildKind) {
    match stamp {
        Some(version) if !version.split('+').next().unwrap_or_default().contains('-') => {
            (version, BuildKind::Release)
        }
        Some(version) => (version, BuildKind::Dev),
        None => (env!("CARGO_PKG_VERSION"), BuildKind::Dev),
    }
}

/// The record's JSON schema (draft-07, every type inlined), generated from [`Record`].
pub fn schema() -> serde_json::Value {
    schemars::generate::SchemaSettings::draft07()
        .with(|settings| settings.inline_subschemas = true)
        .into_generator()
        .into_root_schema_for::<Record>()
        .to_value()
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use serde_json::{Value, json};

    /// The schema registered with the collector for 6.0: uploaded on 2026-12-14
    /// (Definition Version 2.0). 5.1's registered schema stays beside it.
    fn registered() -> Value {
        serde_json::from_str(include_str!("registered-schema-6.0.json")).unwrap()
    }

    fn registered_event() -> Value {
        registered()["definitions"]["events"]["nemoclaw_deployment_finished"].clone()
    }

    /// A succeeded `apply` with every field read.
    pub fn sample() -> Record {
        Record {
            nvidia_source: NvidiaSource::Nemoclaw,
            install_id: "0f8fad5b-d9cb-469f-a165-70867728950e".into(),
            first_run: true,
            test_label: "qa-1120a:onboard-hermes:attempt-2".into(),
            build_kind: BuildKind::Release,
            version: "1.0.0-412".into(),
            previous_version: "none".into(),
            operation: Operation::Apply,
            outcome: Outcome::Succeeded,
            effect: Effect::Initial,
            failure_stage: FailureStage::None,
            duration_ms: 51_200,
            os: "linux".into(),
            arch: "arm64".into(),
            host_context: HostContext::Native,
            deployment_source: "brev".into(),
            cloud: "gcp".into(),
            hardware: "dgx-spark".into(),
            harnesses: ["nvidia.fabric.openclaw".to_string(), "other".to_string()].into(),
            models: ["nvidia/nemotron-3-super-120b-a12b".to_string()].into(),
            inference_hosts: ["local".to_string(), "integrate.api.nvidia.com".to_string()].into(),
            compute_driver: ComputeDriver::Docker,
            sandbox_count: 2,
            agent_count: 3,
            web_search: "none".into(),
            mcp_configured: false,
        }
    }

    #[test]
    fn only_a_stamped_version_without_pre_release_is_a_release() {
        assert_eq!(build_of(Some("1.0.0")), ("1.0.0", BuildKind::Release));
        assert_eq!(build_of(Some("1.0.0+abc")).1, BuildKind::Release);
        for dev in [
            "1.0.0-rc.1",
            "1.0.0-8700",
            "1.0.0-rc.1.8870",
            "1.0.0-dev.1a2b3c",
        ] {
            assert_eq!(build_of(Some(dev)), (dev, BuildKind::Dev));
        }
        assert_eq!(build_of(None), (env!("CARGO_PKG_VERSION"), BuildKind::Dev));
    }

    #[test]
    fn a_value_as_read_is_trimmed_lowercased_and_cut() {
        assert_eq!(as_read("  Dell Inc. \n").as_deref(), Some("dell inc."));
        assert_eq!(
            as_read(&"Ab".repeat(100)).unwrap().chars().count(),
            MAX_WORD
        );
        assert_eq!(as_read("   "), None);
        assert_eq!(as_read(""), None);
    }

    #[test]
    fn records_validate_against_the_generated_and_registered_schemas() {
        let generated = jsonschema::validator_for(&schema()).unwrap();
        let registered = jsonschema::validator_for(&registered()).unwrap();
        let mut unread = sample();
        (unread.install_id, unread.test_label) = ("unknown".into(), String::new());
        (unread.harnesses, unread.models, unread.inference_hosts) = Default::default();
        let mut longest = sample();
        let long = as_read(&"x".repeat(1000)).unwrap();
        (longest.os, longest.arch, longest.cloud, longest.hardware) =
            (long.clone(), long.clone(), long.clone(), long.clone());
        (longest.deployment_source, longest.web_search) = (long.clone(), long.clone());
        longest.inference_hosts = [long].into();
        for record in [sample(), unread, longest] {
            let record = serde_json::to_value(record).unwrap();
            assert!(generated.is_valid(&record), "generated rejects {record}");
            assert!(registered.is_valid(&record), "registered rejects {record}");
        }
    }

    #[test]
    fn generated_schema_holds_every_registered_rule() {
        let generated = schema();
        let event = registered_event();
        let required = |schema: &Value| {
            let mut fields: Vec<_> = schema["required"].as_array().unwrap().clone();
            fields.sort_by_key(|field| field.to_string());
            fields
        };
        assert_eq!(required(&generated), required(&event));
        assert_eq!(generated["additionalProperties"], json!(false));
        let generated = generated["properties"].as_object().unwrap();
        let registered = event["properties"].as_object().unwrap();
        assert_eq!(
            generated.keys().collect::<Vec<_>>(),
            registered.keys().collect::<Vec<_>>()
        );
        for (field, rules) in registered {
            for (rule, value) in rules.as_object().unwrap() {
                let ours = &generated[field][rule];
                if rule == "items" {
                    for (rule, value) in value.as_object().unwrap() {
                        assert_eq!(&ours[rule], value, "{field}");
                    }
                } else {
                    assert_eq!(ours, value, "{field}");
                }
            }
        }
    }

    /// The collector refuses a record with a value too long, a field missing,
    /// or a field the schema does not name; the sender must never send one.
    #[test]
    fn schema_refuses_long_values_missing_and_extra_fields() {
        let registered = jsonschema::validator_for(&registered()).unwrap();
        let mut record = serde_json::to_value(sample()).unwrap();
        for (field, bad) in [
            ("cloud", json!("x".repeat(MAX_WORD + 1))),
            ("models", json!(["x".repeat(65)])),
            ("inferenceHosts", json!(["x".repeat(MAX_WORD + 1)])),
        ] {
            let good = std::mem::replace(&mut record[field], bad);
            assert!(!registered.is_valid(&record), "{field}");
            record[field] = good;
        }
        let mut missing = record.clone();
        missing.as_object_mut().unwrap().remove("webSearch");
        assert!(!registered.is_valid(&missing));
        record["hostName"] = json!("box");
        assert!(!registered.is_valid(&record));
    }
}

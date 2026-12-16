// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::network_presets;

impl JourneyState {
    pub(super) fn put_network_presets(&mut self, selected: Value) -> Result<(), Diagnostics> {
        let sandbox = sandbox_path(&self.authored.values)
            .ok_or_else(|| diagnostic(NETWORK_PRESETS, "Select one sandbox first."))?;
        let network = format!("{sandbox}/network");
        let path = format!("{network}/grants");
        // Always rebuild from the supplied baseline, so deselection cannot remove
        // supplied grants and repeated selections do not accumulate rules.
        let supplied = self.definition.base.supplied();
        let baseline = supplied.pointer(&path);
        let mut grants = baseline
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let selected: Vec<String> = serde_json::from_value(selected)
            .map_err(|_| diagnostic(NETWORK_PRESETS, "Select preset names."))?;
        for name in &selected {
            let preset = network_presets()
                .iter()
                .find(|preset| &preset.name == name)
                .ok_or_else(|| diagnostic(NETWORK_PRESETS, "Unknown network preset."))?;
            let mut harness = preset.grant.clone();
            harness.binaries.clear();
            grants.insert(
                name.clone(),
                serde_json::to_value(harness).expect("grant serializes"),
            );
            grants.insert(
                format!("{name}-tools"),
                serde_json::to_value(&preset.grant).expect("grant serializes"),
            );
        }
        let grants = if selected.is_empty() {
            baseline.cloned()
        } else {
            Some(Value::Object(grants))
        };
        self.authored.put_sdk_field(&path, grants)?;
        if supplied.pointer(&network).is_none()
            && self
                .authored
                .values
                .pointer(&network)
                .and_then(Value::as_object)
                .is_some_and(|fields| fields.is_empty())
        {
            self.authored.put_sdk_field(&network, None)?;
        }
        self.decisions.network_presets = selected;
        Ok(())
    }
}

impl resolver::QuestionResolver<'_> {
    pub(super) fn network_presets_note(&self) -> Option<String> {
        if !self.definition.ask.contains(NETWORK_PRESETS) {
            return None;
        }
        let sandbox = sandbox_path(&self.authored.values)?;
        if self
            .authored
            .values
            .pointer("/spec/gateway/policyAuthority")
            .is_some()
        {
            Some("APF manages this gateway's network policy; network presets are skipped.".into())
        } else if self
            .authored
            .values
            .pointer(&format!("{sandbox}/network/policy"))
            .is_some()
            || self
                .authored
                .values
                .pointer(&format!("{sandbox}/network/policyRef"))
                .is_some()
        {
            Some("This template defines a complete network policy. Edit that policy to change network access; network presets are skipped.".into())
        } else {
            None
        }
    }

    pub(super) fn collect_network_presets(&self, work: &mut resolver::ResolutionWork) {
        if !self.definition.ask.contains(NETWORK_PRESETS)
            || self.decisions.accepted.contains(NETWORK_PRESETS)
            || !matches!(
                harness_kind(&self.authored.values),
                Some("nvidia.fabric.openclaw" | "nvidia.fabric.hermes")
            )
            || self.network_presets_note().is_some()
        {
            return;
        }
        let Some(sandbox) = sandbox_path(&self.authored.values) else {
            return;
        };
        let baseline = self
            .definition
            .base
            .supplied()
            .pointer(&format!("{sandbox}/network/grants"));
        let refs = self
            .authored
            .values
            .pointer(&format!("{sandbox}/network/grantRefs"));
        let mut allowed = Vec::new();
        let mut conflicts = Vec::new();
        for preset in network_presets() {
            let names = [preset.name.clone(), format!("{}-tools", preset.name)];
            if let Some(name) = names.iter().find(|name| {
                baseline.and_then(|grants| grants.get(*name)).is_some()
                    || refs
                        .and_then(Value::as_array)
                        .is_some_and(|refs| refs.contains(&Value::String((*name).clone())))
            }) {
                conflicts.push(format!(
                    "{} unavailable: template already defines {name}",
                    preset.name
                ));
            } else {
                allowed.push(preset.name.clone());
            }
        }
        work.questions.push(JourneyQuestion {
            id: NETWORK_PRESETS.into(), target: QuestionTarget::NetworkPresets,
            reason: JourneyQuestionReason::ExplicitAsk, reopened_because: None,
            note: (!conflicts.is_empty()).then(|| conflicts.join("; ")),
            required: true,
            choices: network_presets().iter().map(|preset| Value::String(preset.name.clone())).collect(),
            kind: JourneyQuestionKind::MultipleSelection,
            suggestion: Some(serde_json::json!(self.decisions.network_presets)),
            schema: serde_json::json!({"type":"array", "uniqueItems":true, "items":{"type":"string", "enum":allowed}}),
            title: Some("Network presets".into()),
            description: Some("Choose additional network access. Space toggles a preset; Enter continues. Leave all unchecked to keep the existing policy. Brave access does not configure search or credentials.".into()),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn journey(change: impl FnOnce(&mut Value)) -> (Capabilities, JourneyState) {
        let mut values: Value = serde_saphyr::from_str(include_str!(
            "../../../nemoclaw-onboarding/src/defaults.yaml"
        ))
        .unwrap();
        change(&mut values);
        let capabilities = Capabilities::available();
        let state = JourneyDefinition::new("network", PartialDocument::from_value(values))
            .ask([NETWORK_PRESETS])
            .start(&capabilities)
            .unwrap();
        (capabilities, state)
    }

    #[test]
    fn selecting_and_deselecting_presets_preserves_supplied_grants() {
        let custom = json!({"endpoints":[{"host":"packages.example.com","port":443}],"binaries":[{"path":"/usr/bin/curl"}]});
        let (capabilities, mut state) = journey(|values| {
            values["spec"]["sandboxes"]["assistant"]["network"] =
                json!({"grants":{"custom":custom}});
        });
        for selected in [json!(["github", "npm"]), json!(["npm"]), json!([])] {
            state
                .answer(&capabilities, NETWORK_PRESETS, Some(selected.clone()))
                .unwrap();
            let grants = &state.values()["spec"]["sandboxes"]["assistant"]["network"]["grants"];
            assert_eq!(
                grants["custom"], custom,
                "supplied access must survive editing"
            );
            assert_eq!(
                grants.as_object().unwrap().len(),
                1 + selected.as_array().unwrap().len() * 2
            );
        }
    }

    #[test]
    fn either_supplied_name_disables_the_entire_preset_including_identical_grants() {
        for name in ["github", "github-tools"] {
            let (capabilities, mut state) = journey(|values| {
                values["spec"]["sandboxes"]["assistant"]["network"] = json!({"grants":{name: serde_json::to_value(&network_presets()[0].grant).unwrap()}});
            });
            let question = state
                .resolve(&capabilities)
                .unwrap()
                .question(NETWORK_PRESETS)
                .unwrap()
                .clone();
            assert!(!question.choice_enabled(&json!("github")));
            assert!(question.note().unwrap().contains(name));
            let before = state.values().clone();
            assert!(
                state
                    .answer(
                        &capabilities,
                        NETWORK_PRESETS,
                        Some(json!(["npm", "github"]))
                    )
                    .is_err()
            );
            assert_eq!(
                state.values(),
                &before,
                "a conflict must add neither preset"
            );
        }
    }

    #[test]
    fn explicit_and_referenced_policies_skip_presets_and_explain_where_to_edit() {
        for policy in [
            json!({"policy":{"explicit":{}}}),
            json!({"policyRef":"custom"}),
        ] {
            let (capabilities, state) = journey(|values| {
                values["spec"]["sandboxes"]["assistant"]["network"] = policy;
            });
            let resolution = state.resolve(&capabilities).unwrap();
            assert!(resolution.question(NETWORK_PRESETS).is_none());
            assert!(
                resolution
                    .information()
                    .iter()
                    .any(|note| note.contains("complete network policy"))
            );
        }
    }

    #[test]
    fn apf_owned_policy_skips_presets() {
        let (capabilities, state) = journey(|values| {
            values["spec"]["gateway"]["policyAuthority"] =
                json!({"apf":{"endpoint":"https://apf.example.com"}});
        });
        let resolution = state.resolve(&capabilities).unwrap();
        assert!(
            resolution.question(NETWORK_PRESETS).is_none(),
            "APF owns the policy"
        );
    }

    #[test]
    fn each_preset_produces_identical_endpoint_rules_for_harness_and_tools() {
        for harness in ["nvidia.fabric.openclaw", "nvidia.fabric.hermes"] {
            let (capabilities, mut state) = journey(|values| {
                values["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!(harness);
            });
            let all = network_presets()
                .iter()
                .map(|preset| preset.name.clone())
                .collect::<Vec<_>>();
            state
                .answer(&capabilities, NETWORK_PRESETS, Some(json!(all)))
                .unwrap();
            for preset in network_presets() {
                let grants = &state.values()["spec"]["sandboxes"]["assistant"]["network"]["grants"];
                let agent: nemoclaw_sdk::config::Grant =
                    serde_json::from_value(grants[&preset.name].clone()).unwrap();
                let tools: nemoclaw_sdk::config::Grant =
                    serde_json::from_value(grants[format!("{}-tools", preset.name)].clone())
                        .unwrap();
                assert_eq!(
                    agent.endpoints, tools.endpoints,
                    "{} endpoints disagree",
                    preset.name
                );
                assert!(
                    agent.binaries.is_empty(),
                    "harness executables come from the image"
                );
                assert!(
                    !tools.binaries.is_empty(),
                    "tools need their own executable access"
                );
                let network = nemoclaw_sdk::config::Network {
                    grants: [
                        (preset.name.clone(), agent),
                        (format!("{}-tools", preset.name), tools),
                    ]
                    .into(),
                    ..Default::default()
                };
                network.validate().unwrap();
            }
        }
    }

    #[test]
    fn deselection_restores_absent_and_empty_network_settings() {
        for network in [None, Some(json!({})), Some(json!({"grants":{}}))] {
            let (capabilities, mut state) = journey(|values| {
                if let Some(network) = network {
                    values["spec"]["sandboxes"]["assistant"]["network"] = network;
                }
            });
            let original = state.values().clone();
            for selection in [json!(["github"]), json!([])] {
                state
                    .answer(&capabilities, NETWORK_PRESETS, Some(selection))
                    .unwrap();
            }
            assert_eq!(state.values(), &original);
        }
    }

    #[test]
    fn referenced_grant_disables_its_preset() {
        for name in ["github", "github-tools"] {
            let (capabilities, state) = journey(|values| {
                values["spec"]["sandboxes"]["assistant"]["network"] = json!({"grantRefs":[name]});
            });
            let resolution = state.resolve(&capabilities).unwrap();
            let question = resolution.question(NETWORK_PRESETS).unwrap();
            assert!(!question.choice_enabled(&json!("github")));
            assert!(question.choice_enabled(&json!("npm")));
        }
    }

    #[test]
    fn other_harnesses_skip_network_presets() {
        let (capabilities, state) = journey(|values| {
            values["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!("example.agent");
        });
        assert!(
            state
                .resolve(&capabilities)
                .unwrap()
                .question(NETWORK_PRESETS)
                .is_none()
        );
    }
}

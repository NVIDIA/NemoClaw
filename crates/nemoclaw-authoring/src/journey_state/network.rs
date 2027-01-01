// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::{DEFAULT_NETWORK_TIER, NETWORK_TIERS, network_presets};

/// Presets a template already defines under `<preset>` or `<preset>-tools`,
/// with the name it uses. The checklist disables them and tiers skip them.
fn preset_conflicts(baseline: Option<&Value>, refs: Option<&Value>) -> Vec<(String, String)> {
    network_presets()
        .iter()
        .filter_map(|preset| {
            [preset.name.clone(), format!("{}-tools", preset.name)]
                .into_iter()
                .find(|name| {
                    baseline.and_then(|grants| grants.get(name)).is_some()
                        || refs
                            .and_then(Value::as_array)
                            .is_some_and(|refs| refs.contains(&Value::String(name.clone())))
                })
                .map(|name| (preset.name.clone(), name))
        })
        .collect()
}

/// Whether the selected harness's images carry the executables presets name.
fn supports_network_presets(values: &Value) -> bool {
    matches!(
        harness_kind(values),
        Some("nvidia.fabric.openclaw" | "nvidia.fabric.hermes")
    )
}

impl JourneyState {
    /// Start the checklist from `tier`'s presets, leaving out any the template
    /// already defines, and ask the checklist again so the user can adjust it.
    pub(super) fn put_network_tier(&mut self, tier: &str) -> Result<(), Diagnostics> {
        let tier = NETWORK_TIERS
            .iter()
            .find(|candidate| candidate.name == tier)
            .ok_or_else(|| diagnostic(NETWORK_TIER, "Unknown network tier."))?;
        let sandbox = sandbox_path(&self.authored.values)
            .ok_or_else(|| diagnostic(NETWORK_TIER, "Select one sandbox first."))?;
        let conflicts = preset_conflicts(
            self.definition
                .base
                .supplied()
                .pointer(&format!("{sandbox}/network/grants")),
            self.authored
                .values
                .pointer(&format!("{sandbox}/network/grantRefs")),
        );
        let selected: Vec<&str> = tier
            .presets
            .iter()
            .copied()
            .filter(|name| !conflicts.iter().any(|(preset, _)| preset == name))
            .collect();
        self.put_network_presets(serde_json::json!(selected))?;
        self.decisions.network_tier = Some(tier.name.into());
        self.decisions.reopen(NETWORK_PRESETS, NETWORK_TIER);
        Ok(())
    }

    /// The tier the user chose, while the checklist holds exactly all of its
    /// presets. Custom, an edited selection, a tier missing a preset the
    /// template already defined, or no choice names no tier.
    pub fn network_tier(&self) -> Option<&str> {
        let name = self.decisions.network_tier.as_deref()?;
        let tier = NETWORK_TIERS
            .iter()
            .find(|tier| tier.name == name && tier.name != "custom")?;
        // The checklist appends a rechecked preset, so compare as sets.
        let selected: BTreeSet<&str> = self
            .decisions
            .network_presets
            .iter()
            .map(String::as_str)
            .collect();
        (selected == tier.presets.iter().copied().collect()).then_some(tier.name)
    }

    /// Presets name OpenClaw and Hermes executables, so a harness without
    /// preset support keeps none of their grants, and returning to a harness
    /// with presets asks for the tier and checklist again.
    pub(super) fn drop_network_presets_without_harness_support(
        &mut self,
    ) -> Result<(), Diagnostics> {
        if supports_network_presets(&self.authored.values) {
            return Ok(());
        }
        if !self.decisions.network_presets.is_empty() {
            self.put_network_presets(serde_json::json!([]))?;
        }
        self.decisions.network_tier = None;
        self.decisions.accepted.remove(NETWORK_TIER);
        self.decisions.accepted.remove(NETWORK_PRESETS);
        Ok(())
    }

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
            || !supports_network_presets(&self.authored.values)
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
        let conflicts = preset_conflicts(baseline, refs);
        let allowed: Vec<String> = network_presets()
            .iter()
            .map(|preset| preset.name.clone())
            .filter(|name| !conflicts.iter().any(|(preset, _)| preset == name))
            .collect();
        let conflicts: Vec<String> = conflicts
            .iter()
            .map(|(preset, name)| format!("{preset} unavailable: template already defines {name}"))
            .collect();
        if self.definition.ask.contains(NETWORK_TIER)
            && !self.decisions.accepted.contains(NETWORK_TIER)
        {
            // A template that adds access of its own keeps it as is unless the
            // user picks a tier.
            let supplies_access = baseline
                .and_then(Value::as_object)
                .is_some_and(|grants| !grants.is_empty())
                || refs
                    .and_then(Value::as_array)
                    .is_some_and(|refs| !refs.is_empty());
            let suggested = self.decisions.network_tier.clone().unwrap_or_else(|| {
                if supplies_access {
                    "custom"
                } else {
                    DEFAULT_NETWORK_TIER
                }
                .into()
            });
            let choices: Vec<Value> = NETWORK_TIERS
                .iter()
                .map(|tier| Value::String(tier.name.into()))
                .collect();
            work.questions.push(JourneyQuestion {
                id: NETWORK_TIER.into(), target: QuestionTarget::NetworkTier,
                reason: JourneyQuestionReason::ExplicitAsk, reopened_because: None,
                note: None,
                required: true,
                schema: serde_json::json!({"type":"string", "enum": choices}),
                choices,
                kind: JourneyQuestionKind::Field,
                suggestion: Some(Value::String(suggested)),
                title: Some("Network tier".into()),
                description: Some("Restricted adds no access. Balanced adds package registries, model downloads and Brave Search, like NemoClaw v0's default. Custom starts with nothing selected. The next step lets you adjust the selection.".into()),
            });
        }
        if self.decisions.accepted.contains(NETWORK_PRESETS) {
            return;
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
    fn the_hugging_face_preset_follows_download_redirects_without_allowing_uploads() {
        let (capabilities, mut state) = journey(|_| {});
        state
            .answer(&capabilities, NETWORK_PRESETS, Some(json!(["huggingface"])))
            .unwrap();
        let grants = &state.values()["spec"]["sandboxes"]["assistant"]["network"]["grants"];
        for name in ["huggingface", "huggingface-tools"] {
            let grant: nemoclaw_sdk::config::Grant =
                serde_json::from_value(grants[name].clone()).unwrap();
            // huggingface.co serves small files itself and redirects the rest:
            // https://huggingface.co/docs/hub/models-downloading#downloading-behind-a-proxy-or-firewall
            for host in [
                "huggingface.co",
                "cas-server.xethub.hf.co",
                "cas-server.xethub-eu.hf.co",
                "transfer.xethub.hf.co",
                "transfer.xethub-eu.hf.co",
                "us.aws.cdn.hf.co",
                "us.gcp.cdn.hf.co",
                "cdn-lfs-us-1.hf.co",
                "cdn-lfs-eu-1.hf.co",
            ] {
                let methods: Vec<_> = grant
                    .endpoints
                    .iter()
                    .filter(|endpoint| {
                        openshell_core::host_pattern::host_matches(
                            endpoint.host.as_deref().unwrap(),
                            host,
                        )
                        .unwrap()
                    })
                    .flat_map(|endpoint| endpoint.rules.as_deref().unwrap())
                    .map(|rule| rule.allow.method.as_deref().unwrap())
                    .collect();
                assert_eq!(methods, ["GET"], "{name} on {host}");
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

    fn tiered(change: impl FnOnce(&mut Value)) -> (Capabilities, JourneyState) {
        let mut values: Value = serde_saphyr::from_str(include_str!(
            "../../../nemoclaw-onboarding/src/defaults.yaml"
        ))
        .unwrap();
        change(&mut values);
        let capabilities = Capabilities::available();
        let state = JourneyDefinition::new("network", PartialDocument::from_value(values))
            .ask([NETWORK_TIER, NETWORK_PRESETS])
            .start(&capabilities)
            .unwrap();
        (capabilities, state)
    }

    fn checklist(state: &JourneyState, capabilities: &Capabilities) -> Value {
        state
            .resolve(capabilities)
            .unwrap()
            .question(NETWORK_PRESETS)
            .expect("the checklist follows the tier")
            .suggestion()
            .cloned()
            .unwrap()
    }

    #[test]
    fn the_tier_comes_first_and_suggests_balanced() {
        for harness in ["nvidia.fabric.openclaw", "nvidia.fabric.hermes"] {
            let (capabilities, state) = tiered(|values| {
                values["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!(harness);
            });
            let resolution = state.resolve(&capabilities).unwrap();
            let ids: Vec<_> = resolution.questions().iter().map(|q| q.id()).collect();
            let tier = ids.iter().position(|id| *id == NETWORK_TIER).unwrap();
            let presets = ids.iter().position(|id| *id == NETWORK_PRESETS).unwrap();
            assert!(
                tier < presets,
                "the tier seeds the checklist, so it comes first"
            );
            let question = resolution.question(NETWORK_TIER).unwrap();
            assert_eq!(
                question.choices(),
                &[json!("restricted"), json!("balanced"), json!("custom")]
            );
            assert_eq!(question.suggestion(), Some(&json!("balanced")));
        }
    }

    #[test]
    fn each_tier_seeds_the_checklist_and_writes_ordinary_grants() {
        for (tier, presets) in [
            ("restricted", json!([])),
            ("balanced", json!(["npm", "pypi", "huggingface", "brave"])),
            ("custom", json!([])),
        ] {
            let (capabilities, mut state) = tiered(|_| {});
            state
                .answer(&capabilities, NETWORK_TIER, Some(json!(tier)))
                .unwrap();
            assert_eq!(checklist(&state, &capabilities), presets, "{tier}");
            let network = &state.values()["spec"]["sandboxes"]["assistant"]["network"];
            let grants = network["grants"].as_object().cloned().unwrap_or_default();
            assert_eq!(
                grants.len(),
                presets.as_array().unwrap().len() * 2,
                "{tier}"
            );
            assert!(network.get("tier").is_none(), "no tier name is saved");
        }
    }

    #[test]
    fn the_checklist_can_still_change_a_tier_selection() {
        let (capabilities, mut state) = tiered(|_| {});
        state
            .answer(&capabilities, NETWORK_TIER, Some(json!("balanced")))
            .unwrap();
        state
            .answer(
                &capabilities,
                NETWORK_PRESETS,
                Some(json!(["npm", "github"])),
            )
            .unwrap();
        let grants = &state.values()["spec"]["sandboxes"]["assistant"]["network"]["grants"];
        assert!(grants.get("github").is_some());
        assert!(grants.get("pypi").is_none());
    }

    #[test]
    fn changing_the_tier_reopens_the_checklist_with_the_new_selection() {
        let (capabilities, mut state) = tiered(|_| {});
        state
            .answer(&capabilities, NETWORK_TIER, Some(json!("balanced")))
            .unwrap();
        state
            .answer(&capabilities, NETWORK_PRESETS, Some(json!(["npm"])))
            .unwrap();
        state
            .answer(&capabilities, NETWORK_TIER, Some(json!("restricted")))
            .unwrap();
        assert_eq!(checklist(&state, &capabilities), json!([]));
        assert!(
            state.values()["spec"]["sandboxes"]["assistant"]
                .get("network")
                .is_none_or(|network| network.get("grants").is_none())
        );
    }

    #[test]
    fn a_tier_skips_presets_the_template_already_defines() {
        let (capabilities, mut state) = tiered(|values| {
            values["spec"]["sandboxes"]["assistant"]["network"] = json!({"grants":{
                "npm": {"endpoints":[{"host":"registry.example.com","port":443}]}
            }});
        });
        assert_eq!(
            state
                .resolve(&capabilities)
                .unwrap()
                .question(NETWORK_TIER)
                .unwrap()
                .suggestion(),
            Some(&json!("custom")),
            "a template with its own grants keeps them unless the user picks a tier"
        );
        state
            .answer(&capabilities, NETWORK_TIER, Some(json!("balanced")))
            .unwrap();
        assert_eq!(
            checklist(&state, &capabilities),
            json!(["pypi", "huggingface", "brave"])
        );
        let grants = &state.values()["spec"]["sandboxes"]["assistant"]["network"]["grants"];
        assert_eq!(
            grants["npm"]["endpoints"][0]["host"],
            "registry.example.com"
        );
        assert_eq!(
            state.network_tier(),
            None,
            "a tier missing one of its presets is not named"
        );
    }

    #[test]
    fn the_tier_is_skipped_wherever_presets_are() {
        let skip: [fn(&mut Value); 3] = [
            |values| {
                values["spec"]["sandboxes"]["assistant"]["harness"]["kind"] = json!("example.agent")
            },
            |values| {
                values["spec"]["sandboxes"]["assistant"]["network"] = json!({"policyRef":"custom"})
            },
            |values| {
                values["spec"]["gateway"]["policyAuthority"] =
                    json!({"apf":{"endpoint":"https://apf.example.com"}})
            },
        ];
        for change in skip {
            let (capabilities, state) = tiered(change);
            assert!(
                state
                    .resolve(&capabilities)
                    .unwrap()
                    .question(NETWORK_TIER)
                    .is_none()
            );
        }
    }

    #[test]
    fn switching_to_a_harness_without_presets_removes_the_tier_grants() {
        let values: Value = serde_saphyr::from_str(include_str!(
            "../../../nemoclaw-onboarding/src/defaults.yaml"
        ))
        .unwrap();
        let capabilities = Capabilities::available();
        let harness = "/spec/sandboxes/assistant/harness/kind";
        let mut state = JourneyDefinition::new("network", PartialDocument::from_value(values))
            .ask([harness, NETWORK_TIER, NETWORK_PRESETS])
            .start(&capabilities)
            .unwrap();
        state
            .answer(
                &capabilities,
                harness,
                Some(json!("nvidia.fabric.openclaw")),
            )
            .unwrap();
        state
            .answer(&capabilities, NETWORK_TIER, Some(json!("balanced")))
            .unwrap();
        state
            .answer(&capabilities, harness, Some(json!("nvidia.fabric.pi")))
            .unwrap();
        let sandbox = &state.values()["spec"]["sandboxes"]["assistant"];
        assert!(
            sandbox
                .get("network")
                .is_none_or(|network| network.get("grants").is_none()),
            "{sandbox}"
        );
        state
            .answer(&capabilities, harness, Some(json!("nvidia.fabric.hermes")))
            .unwrap();
        assert!(
            state
                .resolve(&capabilities)
                .unwrap()
                .question(NETWORK_TIER)
                .is_some(),
            "returning to a harness with presets asks for the tier again"
        );
    }

    #[test]
    fn the_chosen_tier_is_named_until_the_checklist_differs_from_it() {
        let (capabilities, mut state) = tiered(|_| {});
        assert_eq!(state.network_tier(), None, "nothing chosen yet");
        state
            .answer(&capabilities, NETWORK_TIER, Some(json!("balanced")))
            .unwrap();
        assert_eq!(state.network_tier(), Some("balanced"));
        state
            .answer(&capabilities, NETWORK_PRESETS, Some(json!(["npm"])))
            .unwrap();
        assert_eq!(state.network_tier(), None, "an edited selection is no tier");
        state
            .answer(
                &capabilities,
                NETWORK_PRESETS,
                Some(json!(["npm", "pypi", "huggingface", "brave"])),
            )
            .unwrap();
        assert_eq!(state.network_tier(), Some("balanced"));
        state
            .answer(
                &capabilities,
                NETWORK_PRESETS,
                Some(json!(["pypi", "huggingface", "brave", "npm"])),
            )
            .unwrap();
        assert_eq!(
            state.network_tier(),
            Some("balanced"),
            "rechecking a preset changes only its order"
        );
        state
            .answer(&capabilities, NETWORK_TIER, Some(json!("custom")))
            .unwrap();
        assert_eq!(state.network_tier(), None, "custom names no tier");
    }
}

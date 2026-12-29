// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Records deliberate answers, omissions, and dependency invalidation.

use super::*;

/// State of a route that the journey switched to a managed local service.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ManagedRoute {
    pub(super) kind: ManagedServiceKind,
    pub(super) service: String,
    pub(super) model_accepted: bool,
    pub(super) wrote_max_tokens: bool,
}

/// The user's decisions about applicable questions, separate from supplied values.
#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct DecisionRecord {
    pub(super) accepted: BTreeSet<String>,
    pub(super) targets: BTreeMap<String, QuestionTarget>,
    pub(super) reopened_by: BTreeMap<String, String>,
    pub(super) omitted: BTreeSet<String>,
    pub(super) network_presets: Vec<String>,
    pub(super) network_tier: Option<String>,
    pub(super) selected_presets: BTreeMap<usize, ProviderPreset>,
    pub(super) accepted_presets: BTreeSet<usize>,
    pub(super) managed_routes: BTreeMap<usize, ManagedRoute>,
    pub(super) accepted_model_settings: BTreeSet<(usize, String)>,
    pub(super) omitted_model_settings: BTreeSet<(usize, String)>,
    pub(super) reopened_model_settings: BTreeMap<(usize, String), String>,
    /// Questions the journey answered itself, such as an image question the
    /// engine's one image for the harness settles, until the user answers them.
    pub(super) defaulted: BTreeSet<String>,
    /// What choosing local NIM replaced, which another provider choice restores.
    pub(super) before_local_nim: Option<Vec<ReplacedByNim>>,
    /// The route the local NIM choice serves.
    pub(super) local_nim_route: Option<usize>,
    /// The chosen NIM's model, NGC credential and image when another provider
    /// replaced it, which choosing local NIM again reuses.
    pub(super) left_local_nim: Option<LeftLocalNim>,
    /// The qualified settings the local NIM choice decided, which aren't asked.
    pub(super) local_nim_decided: BTreeSet<String>,
}

/// A value choosing local NIM replaced.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct ReplacedByNim {
    pub(super) path: String,
    pub(super) before: Option<Value>,
    /// What the NIM choice wrote there.
    pub(super) written: Option<Value>,
    /// Whether only the NIM choice uses the value, so leaving it always
    /// restores the earlier one. A value other answers share is restored only
    /// while it still holds what the NIM choice wrote.
    pub(super) nim_only: bool,
}

/// What the user gave a chosen NIM that another provider then replaced.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct LeftLocalNim {
    pub(super) model: String,
    pub(super) ngc_credential: Option<Value>,
    pub(super) image: Option<Value>,
}

impl DecisionRecord {
    pub(super) fn status(&self, id: &str, selected_route: Option<usize>) -> DecisionStatus {
        // Native model settings and the compound provider preset are decisions
        // about one route, even though their question IDs contain no route index.
        if matches!(
            self.targets.get(id),
            Some(QuestionTarget::ModelSetting { .. })
        ) {
            return selected_route.map_or(DecisionStatus::Unreviewed, |route| {
                let key = (route, id.to_owned());
                if let Some(because) = self.reopened_model_settings.get(&key) {
                    DecisionStatus::Reopened {
                        because: because.clone(),
                    }
                } else if self.omitted_model_settings.contains(&key) {
                    DecisionStatus::Omitted
                } else if self.accepted_model_settings.contains(&key) {
                    DecisionStatus::Accepted
                } else {
                    DecisionStatus::Unreviewed
                }
            });
        }
        if matches!(
            self.targets.get(id),
            Some(QuestionTarget::InferencePreset { .. })
        ) {
            return if selected_route.is_some_and(|route| self.accepted_presets.contains(&route)) {
                DecisionStatus::Accepted
            } else {
                DecisionStatus::Unreviewed
            };
        }
        if matches!(
            self.targets.get(id),
            Some(QuestionTarget::ManagedModel { .. })
        ) {
            return if selected_route.is_some_and(|route| {
                self.managed_routes
                    .get(&route)
                    .is_some_and(|managed| managed.model_accepted)
            }) {
                DecisionStatus::Accepted
            } else {
                DecisionStatus::Unreviewed
            };
        }
        if let Some(because) = self.reopened_by.get(id) {
            DecisionStatus::Reopened {
                because: because.clone(),
            }
        } else if self.omitted.contains(id) {
            DecisionStatus::Omitted
        } else if self.accepted.contains(id) {
            DecisionStatus::Accepted
        } else {
            DecisionStatus::Unreviewed
        }
    }

    pub(super) fn record_answer(&mut self, id: &str, target: &QuestionTarget, omitted: bool) {
        self.accepted.insert(id.into());
        self.targets.insert(id.into(), target.clone());
        self.reopened_by.remove(id);
        self.defaulted.remove(id);
        if let QuestionTarget::ModelSetting { route, .. } = target {
            let key = (*route, id.to_owned());
            self.accepted_model_settings.insert(key.clone());
            self.reopened_model_settings.remove(&key);
            if omitted {
                self.omitted_model_settings.insert(key);
            } else {
                self.omitted_model_settings.remove(&key);
            }
        } else if let QuestionTarget::InferencePreset { route } = target {
            self.accepted_presets.insert(*route);
        } else if let QuestionTarget::ManagedModel { route, .. } = target {
            if let Some(managed) = self.managed_routes.get_mut(route) {
                managed.model_accepted = true;
            }
        } else if omitted {
            self.omitted.insert(id.into());
        } else {
            self.omitted.remove(id);
        }
    }

    pub(super) fn reopen(&mut self, id: &str, cause: &str) {
        if self.accepted.remove(id) || self.reopened_by.contains_key(id) {
            self.reopened_by.insert(id.into(), cause.into());
        }
    }

    pub(super) fn reopen_omission(&mut self, id: &str, target: &QuestionTarget, cause: &str) {
        match target {
            QuestionTarget::ModelSetting { route, .. } => {
                let key = (*route, id.to_owned());
                if self.omitted_model_settings.remove(&key) {
                    self.accepted_model_settings.remove(&key);
                    self.reopened_model_settings.insert(key, cause.into());
                }
            }
            QuestionTarget::AdapterSetting { .. } | QuestionTarget::WorkflowSetting { .. }
                if self.omitted.remove(id) =>
            {
                self.reopen(id, cause);
            }
            _ => {}
        }
    }

    pub(super) fn forget_model_settings(&mut self, route: usize) {
        self.accepted_model_settings
            .retain(|(index, _)| *index != route);
        self.omitted_model_settings
            .retain(|(index, _)| *index != route);
        self.reopened_model_settings
            .retain(|(index, _), _| *index != route);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reopening_a_model_omission_leaves_other_routes_omitted() {
        let mut record = DecisionRecord::default();
        let id = "model:/api_key";
        let target = |route| QuestionTarget::ModelSetting {
            route,
            pointer: "/api_key".into(),
        };
        record.record_answer(id, &target(0), true);
        record.record_answer(id, &target(1), true);
        record.reopen_omission(id, &target(0), "model:/mode");
        assert_eq!(
            record.status(id, Some(0)),
            DecisionStatus::Reopened {
                because: "model:/mode".into(),
            }
        );
        assert_eq!(record.status(id, Some(1)), DecisionStatus::Omitted);
        record.record_answer(id, &target(1), false);
        assert_eq!(record.status(id, Some(1)), DecisionStatus::Accepted);
        assert_eq!(
            record.status(id, Some(0)),
            DecisionStatus::Reopened {
                because: "model:/mode".into(),
            }
        );
        record.record_answer(id, &target(0), false);
        assert_eq!(record.status(id, Some(0)), DecisionStatus::Accepted);
    }

    #[test]
    fn model_and_preset_decisions_follow_the_selected_route() {
        let mut record = DecisionRecord::default();
        let setting = "model:/model_metadata/contextWindow";
        record.record_answer(
            setting,
            &QuestionTarget::ModelSetting {
                route: 0,
                pointer: "/model_metadata/contextWindow".into(),
            },
            false,
        );
        record.record_answer(
            "inference:preset",
            &QuestionTarget::InferencePreset { route: 0 },
            false,
        );
        assert_eq!(record.status(setting, Some(0)), DecisionStatus::Accepted);
        assert_eq!(
            record.status("inference:preset", Some(0)),
            DecisionStatus::Accepted
        );
        assert_eq!(record.status(setting, Some(1)), DecisionStatus::Unreviewed);
        assert_eq!(
            record.status("inference:preset", Some(1)),
            DecisionStatus::Unreviewed
        );
        record.omitted_model_settings.insert((1, setting.into()));
        assert_eq!(record.status(setting, Some(1)), DecisionStatus::Omitted);
    }

    #[test]
    fn recording_uses_the_resolved_target_instead_of_the_display_id() {
        let mut record = DecisionRecord::default();
        record.record_answer(
            "a display id with no route prefix",
            &QuestionTarget::InferencePreset { route: 2 },
            false,
        );
        assert!(record.accepted_presets.contains(&2));
    }
}

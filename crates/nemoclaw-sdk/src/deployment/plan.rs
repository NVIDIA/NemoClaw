// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use super::*;
#[derive(Deserialize)]
pub(super) struct Plan {
    #[serde(default)]
    pub resource_changes: Vec<ResourceChange>,
    #[serde(default)]
    pub resource_drift: Vec<ResourceChange>,
    #[serde(default)]
    pub planned_values: Value,
    /// The state after refresh, which holds the data reads made while planning.
    #[serde(default)]
    pub prior_state: Value,
}
/// A planned change, with OpenShell refs rewritten into the row fields they
/// carry so it compares with compiled rows.
#[derive(Deserialize)]
#[serde(from = "PlannedResourceChange")]
pub(super) struct ResourceChange {
    pub mode: Option<String>,
    pub address: String,
    pub deposed: Option<String>,
    /// Why OpenTofu replaces the resource, such as `replace_by_triggers`.
    pub action_reason: Option<String>,
    pub change: PlannedChange,
}
#[derive(Deserialize)]
struct PlannedResourceChange {
    #[serde(default)]
    mode: Option<String>,
    address: String,
    #[serde(default)]
    deposed: Option<String>,
    #[serde(default)]
    action_reason: Option<String>,
    change: PlannedChange,
}
impl From<PlannedResourceChange> for ResourceChange {
    fn from(planned: PlannedResourceChange) -> Self {
        let mut change = planned.change;
        if planned.mode.as_deref() != Some("data")
            && let Some((kind, _)) = planned.address.split_once('.')
        {
            nemoclaw_openshell::flatten(kind, &mut change.before);
            nemoclaw_fabric::agent::flatten(kind, &mut change.before);
            nemoclaw_openshell::flatten(kind, &mut change.after);
            nemoclaw_fabric::agent::flatten(kind, &mut change.after);
        }
        Self {
            mode: planned.mode,
            address: planned.address,
            deposed: planned.deposed,
            action_reason: planned.action_reason,
            change,
        }
    }
}
fn observation(
    change: &ResourceChange,
    seen: &mut BTreeSet<String>,
    allowed: &BTreeMap<String, Row>,
    destroying: bool,
) -> Result<bool, Error> {
    if change.mode.as_deref() != Some("data") {
        if change.mode.as_deref().is_some_and(|mode| mode != "managed") {
            return Err(Error::Conflict(
                "plan contains an unsupported resource mode",
            ));
        }
        return Ok(false);
    }
    // Callers add every observation the compiled graph reads to `allowed`.
    if change.deposed.is_some()
        || !allowed.contains_key(&change.address)
        || !seen.insert(change.address.clone())
        || !(change.change.actions == ["no-op"]
            || (!destroying && change.change.actions == ["read"])
            || (destroying && change.change.actions == ["delete"]))
    {
        return Err(Error::Conflict("plan contains an unexpected observation"));
    }
    Ok(true)
}
#[derive(Deserialize)]
pub(super) struct PlannedChange {
    pub actions: Vec<String>,
    #[serde(default)]
    pub before: Value,
    #[serde(default)]
    pub after: Value,
    /// The attributes known only after apply.
    #[serde(default)]
    pub after_unknown: Value,
}

/// Whether `change` takes another credential value: it leaves an inference
/// or API registration's credential digest unknown until apply.
fn takes_credential(change: &ResourceChange) -> bool {
    let kind = change.address.split_once('.').map(|(kind, _)| kind);
    matches!(kind, Some("openshell_inference" | "openshell_api"))
        && change.deposed.is_none()
        && change.change.after_unknown["credential_digest"] == true
}
/// Detect newly declared writable filesystem grants.
/// This compares authored policies, not effective runtime permissions.
fn filesystem_write_grants_expanded(change: &ResourceChange) -> bool {
    use nemoclaw_openshell::runtime::{PolicyInput, path_is_granted};

    if !change.address.starts_with("openshell_sandbox.")
        || change.deposed.is_some()
        || change.change.actions.iter().any(|action| action == "no-op")
        || change.change.after_unknown == true
        || change.change.after_unknown["policy_json"] == true
        || change.change.after_unknown["policy_authority"] == true
    {
        return false;
    }

    let compare = || -> Option<bool> {
        let before = &change.change.before;
        let after = &change.change.after;

        for state in [before, after] {
            match state.get("policy_authority") {
                None | Some(Value::Null) => {}
                Some(Value::String(authority)) if authority.is_empty() => {}
                _ => return None,
            }
        }

        let prior: PolicyInput = serde_json::from_str(before["policy_json"].as_str()?).ok()?;
        let proposed: PolicyInput = serde_json::from_str(after["policy_json"].as_str()?).ok()?;

        let prior = prior.explicit?;
        let proposed = proposed.explicit?;

        prior.to_proto().ok()?;
        proposed.to_proto().ok()?;

        let prior = prior.filesystem_policy?;
        let proposed = proposed.filesystem_policy?;

        let old = prior.read_write.unwrap_or_default();
        let new = proposed.read_write.unwrap_or_default();

        Some(
            new.iter().any(|path| !path_is_granted(path, &old))
                || (!prior.include_workdir.unwrap_or(false)
                    && proposed.include_workdir.unwrap_or(false)),
        )
    };

    compare().unwrap_or(false)
}
/// Why a registration updates, or a sandbox is replaced, for a credential: the
/// registration takes another value, and the sandbox attaches it, so its
/// agent must start again to use it.
fn credential_reason(plan: &Plan, change: &ResourceChange) -> Option<String> {
    if takes_credential(change) && change.change.actions == ["update"] {
        return Some("credential changed".into());
    }
    if !change.address.starts_with("openshell_sandbox.")
        || change.action_reason.as_deref() != Some("replace_by_triggers")
    {
        return None;
    }
    let attached: Vec<String> =
        serde_json::from_str(change.change.before["provider_names_json"].as_str()?).ok()?;
    plan.resource_changes
        .iter()
        .filter(|registration| takes_credential(registration))
        .find(|registration| {
            // A sandbox's `providers` take each registration's `ref`, which
            // names it by its `registration` attribute.
            registration.change.before["registration"]
                .as_str()
                .is_some_and(|name| attached.iter().any(|attached| attached == name))
        })
        .map(|registration| format!("attached credential changed: {}", registration.address))
}
/// Sandboxes to replace so each newly created agent gets a new sandbox.
///
/// A start that failed or lost its reply may have left a runtime running, and
/// Fabric can't tell a retry from a new start (NVIDIA/NeMo-Fabric#487). So an
/// agent created in a sandbox that already exists replaces that sandbox too,
/// and the plan shows it.
pub(super) fn sandboxes_for_new_agents(plan: &Plan) -> Vec<String> {
    let managed = |change: &&ResourceChange| {
        change.mode.as_deref() != Some("data") && change.deposed.is_none()
    };
    let creates = |address: &str| {
        plan.resource_changes.iter().filter(managed).any(|change| {
            change.address == address
                && change
                    .change
                    .actions
                    .iter()
                    .any(|action| action == "create")
        })
    };
    let prefix = format!("{}.", nemoclaw_fabric::agent::RESOURCE_TYPE);
    plan.resource_changes
        .iter()
        .filter(managed)
        .filter(|change| change.change.actions == ["create"])
        .filter_map(|change| change.address.strip_prefix(&prefix))
        .map(|name| format!("openshell_sandbox.{name}"))
        .filter(|sandbox| {
            plan.resource_changes
                .iter()
                .any(|change| &change.address == sandbox)
                && !creates(sandbox)
        })
        .collect()
}

fn identity(change: &ResourceChange, expected: &Row, binding: &StateBinding) -> Result<(), Error> {
    if change.change.before["id"] != binding.id {
        return Err(Error::Conflict("plan changed a durable resource identity"));
    }
    for key in [
        "name",
        "namespace",
        "chart",
        "workspace",
        "owner",
        "generation",
        "spec",
        "compute_driver",
        "engine",
        "endpoint",
        "image",
        "network_cidr",
        "kubeconfig_env",
        "context",
        "authentication_profile",
    ] {
        if let Some(value) = expected.get(key)
            && change.change.before[key] != *value
        {
            return Err(Error::Conflict(
                "plan ownership or configuration disagrees with retained intent",
            ));
        }
    }
    if change.address == crate::kubernetes::gateway::ADDRESS && !change.change.after.is_null() {
        for key in ["name", "namespace", "chart"] {
            if let Some(value) = expected.get(key)
                && change.change.after[key] != *value
            {
                return Err(Error::Conflict(
                    "plan would change the retained Helm release identity",
                ));
            }
        }
    }
    Ok(())
}
pub(super) use crate::docker_compute::is_disposable as disposable;

pub(super) fn reconstructible(address: &str) -> bool {
    address.starts_with("terraform_data.")
        || address.split_once('.').is_some_and(|(kind, _)| {
            crate::backend::openshell_lifecycle(kind)
                == Some(crate::backend::OpenShellLifecycle::Reconstructible)
        })
}

fn standard_actions(actions: &[String]) -> bool {
    matches!(
        actions
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>()
            .as_slice(),
        ["no-op"]
            | ["create"]
            | ["update"]
            | ["delete"]
            | ["delete", "create"]
            | ["create", "delete"]
    )
}

pub(super) fn check_plan(
    plan: &Plan,
    allowed: &BTreeMap<String, Row>,
    bindings: &BTreeMap<String, StateBinding>,
) -> Result<Vec<Change>, Error> {
    let mut seen = BTreeSet::new();
    let mut changes = Vec::new();
    let mut observations = BTreeSet::new();
    let mut cleanup_seen = BTreeSet::new();
    for change in &plan.resource_changes {
        if observation(change, &mut observations, allowed, false)? {
            continue;
        }
        if reconstructible(&change.address) || disposable(&change.address) {
            // OpenTofu state and provider refresh own physical identities,
            // absence and replacement cleanup. The SDK only checks graph scope.
            if !allowed.contains_key(&change.address) && !bindings.contains_key(&change.address) {
                return Err(Error::Conflict("plan contains an undeclared resource"));
            }
            let resource = if let Some(key) = &change.deposed {
                if change.address.starts_with("docker_volume.")
                    || !cleanup_seen.insert((change.address.clone(), key.clone()))
                {
                    return Err(Error::Conflict("plan contains invalid replacement cleanup"));
                }
                format!("{} (deposed {key})", change.address)
            } else {
                if !seen.insert(&change.address) {
                    return Err(Error::Conflict("plan contains a duplicate resource"));
                }
                change.address.clone()
            };
            if !standard_actions(&change.change.actions) {
                return Err(Error::Conflict(
                    "plan contains unsupported resource actions",
                ));
            }
            if change.change.actions != ["no-op"] {
                let replaced = ["delete", "create"].iter().all(|action| {
                    change
                        .change
                        .actions
                        .iter()
                        .any(|planned| planned == action)
                });
                let reason = change
                    .change
                    .before
                    .get("exited")
                    .and_then(serde_json::Value::as_str)
                    .filter(|exited| replaced && !exited.is_empty())
                    .map(|exited| format!("sandbox exited: {exited}"))
                    .or_else(|| {
                        (change.address.split_once('.').map(|(kind, _)| kind)
                            == Some(nemoclaw_fabric::agent::RESOURCE_TYPE)
                            && change.change.before["running"] == "false")
                            .then(|| "agent runtime is not running".to_owned())
                    })
                    .or_else(|| credential_reason(plan, change));
                let reason = if filesystem_write_grants_expanded(change) {
                    let warning = "declared filesystem write grants expanded";
                    Some(match reason {
                        Some(existing) => format!("{existing}; {warning}"),
                        None => warning.to_owned(),
                    })
                } else {
                    reason
                };
                changes.push(Change {
                    resource,
                    actions: change.change.actions.clone(),
                    reason,
                });
            }
            continue;
        }
        if change.deposed.is_some() {
            return Err(Error::Conflict("plan contains invalid replacement cleanup"));
        }
        let expected = allowed
            .get(&change.address)
            .ok_or(Error::Conflict("plan contains an undeclared resource"))?;
        let replacement = change.change.actions == ["delete", "create"]
            && change.address.starts_with("openshell_podman_gateway.")
            && bindings.contains_key(&change.address);
        if !seen.insert(&change.address)
            || (!replacement
                && (change.change.actions.len() != 1
                    || !["no-op", "create", "update"].contains(&change.change.actions[0].as_str())))
        {
            return Err(Error::Conflict(
                "plan would remove, replace, or duplicate a resource",
            ));
        }
        if let Some(binding) = bindings.get(&change.address) {
            if change.change.actions[0] == "create" {
                return Err(Error::Conflict(
                    "plan would recreate an established resource",
                ));
            }
            identity(change, expected, binding)?;
        }
        if change.change.actions[0] != "no-op" {
            changes.push(Change {
                resource: change.address.clone(),
                actions: change.change.actions.clone(),
                reason: None,
            });
        }
    }
    if allowed
        .keys()
        .filter(|address| !address.starts_with("data."))
        .any(|address| !seen.contains(address))
    {
        return Err(Error::Conflict("plan omitted a required resource"));
    }
    Ok(changes)
}
pub(super) fn check_destroy_plan(
    plan: &Plan,
    allowed: &BTreeMap<String, Row>,
    bindings: &BTreeMap<String, StateBinding>,
    retained: &BTreeSet<String>,
) -> Result<Vec<Change>, Error> {
    let mut absent = BTreeSet::new();
    let mut seen = BTreeSet::new();
    let mut changes = Vec::new();
    let mut observations = BTreeSet::new();
    let delegated = |address: &str| {
        !retained.contains(address) && (reconstructible(address) || disposable(address))
    };
    for drift in &plan.resource_drift {
        if observation(drift, &mut observations, allowed, true)? {
            continue;
        }
        if !allowed.contains_key(&drift.address) {
            return Err(Error::Conflict(
                "destroy plan reports changes to an undeclared resource",
            ));
        }
        // OpenTofu refresh owns absence and old replacement objects for these
        // resources. Retained data and durable identities still require proof.
        if delegated(&drift.address) {
            continue;
        }
        if drift.deposed.is_some() {
            return Err(Error::Conflict("plan contains invalid replacement cleanup"));
        }
        if !bindings.contains_key(&drift.address) {
            return Err(Error::Conflict(
                "destroy plan reports changes to a resource without a saved ID",
            ));
        }
        if drift.address == crate::kubernetes::gateway::ADDRESS
            && drift.change.actions == ["delete"]
        {
            // Helm IDs contain only the release name, so namespace and chart
            // must also match before absence can settle partial teardown.
            identity(drift, &allowed[&drift.address], &bindings[&drift.address])?;
            // The Helm provider can report absence after a release lookup
            // failure. Require the authentication resource's independent
            // Secret-metadata observation before retiring this binding.
            let auth_address = "openshell_kubernetes_auth.runtime";
            let confirmed = plan.resource_changes.iter().any(|change| {
                change.address == auth_address
                    && change.mode.as_deref() == Some("managed")
                    && change.deposed.is_none()
                    && change.change.actions == ["delete"]
                    && change.change.before["release_present"] == "false"
                    && bindings.get(auth_address).is_some_and(|binding| {
                        !binding.id.is_empty() && change.change.before["id"] == binding.id
                    })
            });
            if !confirmed {
                return Err(Error::Conflict(
                    "Helm release absence requires an independent Kubernetes observation; state retained",
                ));
            }
        }
        if drift.change.actions == ["delete"]
            && (!absent.insert(&drift.address)
                || retained.contains(&drift.address)
                || drift.change.before["id"] != bindings[&drift.address].id)
        {
            return Err(Error::Conflict(
                "destroy plan lost a retained or differently bound resource",
            ));
        }
    }
    let mut observations = BTreeSet::new();
    let mut cleanup_seen = BTreeSet::new();
    for change in &plan.resource_changes {
        if observation(change, &mut observations, allowed, true)? {
            continue;
        }
        let expected = allowed.get(&change.address).ok_or(Error::Conflict(
            "destroy plan contains an undeclared resource",
        ))?;
        if delegated(&change.address) {
            let resource = if let Some(key) = &change.deposed {
                if change.address.starts_with("docker_volume.")
                    || !cleanup_seen.insert((change.address.clone(), key.clone()))
                {
                    return Err(Error::Conflict("plan contains invalid replacement cleanup"));
                }
                format!("{} (deposed {key})", change.address)
            } else {
                if !seen.insert(&change.address) {
                    return Err(Error::Conflict(
                        "destroy plan contains a duplicate resource",
                    ));
                }
                change.address.clone()
            };
            let absent = change.change.actions == ["no-op"]
                && change.change.before.is_null()
                && change.change.after.is_null();
            if change.change.actions != ["delete"] && !absent {
                return Err(Error::Conflict(
                    "destroy plan would create, update, replace, forget, or delete retained data",
                ));
            }
            if !absent {
                changes.push(Change {
                    resource,
                    actions: change.change.actions.clone(),
                    reason: None,
                });
            }
            continue;
        }
        if change.deposed.is_some() {
            return Err(Error::Conflict("plan contains invalid replacement cleanup"));
        }
        let binding = bindings.get(&change.address).ok_or(Error::Conflict(
            "destroy plan contains a resource without a saved ID",
        ))?;
        if !seen.insert(&change.address) || absent.contains(&change.address) {
            return Err(Error::Conflict(
                "destroy plan contains a duplicate resource",
            ));
        }
        if !disposable(&change.address) {
            identity(change, expected, binding)?;
        }
        let action = if retained.contains(&change.address) {
            "no-op"
        } else {
            "delete"
        };
        if change.change.actions != [action] {
            return Err(Error::Conflict(
                "destroy plan would create, update, replace, forget, or delete retained data",
            ));
        }
        if action == "delete" {
            changes.push(Change {
                resource: change.address.clone(),
                actions: change.change.actions.clone(),
                reason: None,
            });
        }
    }
    if bindings.iter().any(|(key, binding)| {
        !delegated(key) && !binding.id.is_empty() && !seen.contains(key) && !absent.contains(key)
    }) {
        return Err(Error::Conflict(
            "destroy plan omitted a resource without confirmed absence",
        ));
    }
    Ok(changes)
}

impl Plan {
    /// Prerequisites `report`, this plan's discovery, leaves unresolved. A
    /// discovery output OpenTofu cannot compute yet has no reads to classify.
    pub(super) fn discovery_deferred(&self, report: &DiscoveryReport) -> Vec<String> {
        let mut deferred = report.deferred();
        if report.observations.is_empty()
            && self.planned_values.pointer("/outputs/discovery").is_some()
            && self
                .planned_values
                .pointer("/outputs/discovery/value")
                .is_none()
        {
            deferred.push(
                "Target discovery remains unknown until its provider inputs can be resolved."
                    .into(),
            );
        }
        deferred
    }
}

#[cfg(test)]
mod native_helm_tests {
    use super::*;

    const ADDRESS: &str = "helm_release.gateway";

    fn saved() -> (BTreeMap<String, Row>, BTreeMap<String, StateBinding>, Value) {
        let values = json!({
            "id": "nc-owned", "name": "nc-owned", "namespace": "owned-agents",
            "chart": crate::kubernetes::gateway::CHART
        });
        let expected = [
            ("name".into(), "nc-owned".into()),
            ("namespace".into(), "owned-agents".into()),
            ("chart".into(), crate::kubernetes::gateway::CHART.into()),
        ]
        .into();
        (
            [(ADDRESS.into(), expected)].into(),
            [(
                ADDRESS.into(),
                serde_json::from_value(values.clone()).unwrap(),
            )]
            .into(),
            values,
        )
    }

    fn changes(changes: &[(&str, &[&str])]) -> Plan {
        let changes: Vec<Value> = changes
            .iter()
            .map(|(address, actions)| json!({"mode":"managed", "address":address, "change":{"actions":actions}}))
            .collect();
        serde_json::from_value(json!({ "resource_changes": changes })).unwrap()
    }

    #[test]
    fn a_new_agent_in_an_existing_sandbox_replaces_the_sandbox() {
        let plan = changes(&[
            ("openshell_sandbox.kept", &["no-op"]),
            ("fabric_agent.kept", &["create"]),
            ("openshell_sandbox.updated", &["update"]),
            ("fabric_agent.updated", &["create"]),
            // A sandbox created alongside its agent needs nothing more.
            ("openshell_sandbox.new", &["create"]),
            ("fabric_agent.new", &["create"]),
            ("openshell_sandbox.replaced", &["delete", "create"]),
            ("fabric_agent.replaced", &["delete", "create"]),
            ("openshell_sandbox.unchanged", &["no-op"]),
            ("fabric_agent.unchanged", &["no-op"]),
        ]);
        assert_eq!(
            super::sandboxes_for_new_agents(&plan),
            ["openshell_sandbox.kept", "openshell_sandbox.updated"]
        );
    }

    #[test]
    fn a_replaced_exited_sandbox_reports_why() {
        let address = "openshell_sandbox.assistant";
        let allowed: BTreeMap<String, Row> = [(address.to_owned(), Row::new())].into();
        let plan: Plan = serde_json::from_value(json!({"resource_changes":[{
            "mode":"managed", "address":address,
            "change":{
                "actions":["delete", "create"],
                "before":{"exited":"SANDBOX_PHASE_ERROR, reason ContainerExited, exit code 1"},
                "after":{}
            }
        }]}))
        .unwrap();
        let changes = check_plan(&plan, &allowed, &BTreeMap::new()).unwrap();
        assert_eq!(
            changes[0].reason.as_deref(),
            Some("sandbox exited: SANDBOX_PHASE_ERROR, reason ContainerExited, exit code 1")
        );
    }

    #[test]
    fn an_agent_restarted_because_its_runtime_stopped_reports_why() {
        let address = "fabric_agent.assistant";
        let allowed: BTreeMap<String, Row> = [(address.to_owned(), Row::new())].into();
        let plan: Plan = serde_json::from_value(json!({"resource_changes":[{
            "mode":"managed", "address":address,
            "change":{"actions":["update"], "before":{"running":"false"}, "after":{}}
        }]}))
        .unwrap();
        let changes = check_plan(&plan, &allowed, &BTreeMap::new()).unwrap();
        assert_eq!(
            changes[0].reason.as_deref(),
            Some("agent runtime is not running")
        );
    }

    #[test]
    fn a_new_credential_value_says_why_its_registration_and_attached_sandboxes_change() {
        let registration = "openshell_api.bookings";
        let resource = |address: &str, actions: &[&str], before: Value| {
            let replaced = actions.len() == 2;
            json!({"mode":"managed", "address":address,
            "action_reason": if replaced { json!("replace_by_triggers") } else { Value::Null },
            "change":{"actions":actions, "before":before, "after":{},
                "after_unknown": if address == registration {
                    json!({"credential_digest": true})
                } else {
                    json!({})
                }}})
        };
        let attaching = |names: &[&str]| json!({"provider_names_json": json!(names).to_string()});
        let plan: Plan = serde_json::from_value(json!({"resource_changes":[
            resource(registration, &["update"], json!({"registration":"bookings"})),
            resource("openshell_sandbox.assistant", &["delete", "create"], attaching(&["local", "bookings"])),
            resource("openshell_sandbox.reader", &["delete", "create"], attaching(&["local"])),
        ]}))
        .unwrap();
        let allowed: BTreeMap<String, Row> = [
            registration,
            "openshell_sandbox.assistant",
            "openshell_sandbox.reader",
        ]
        .map(|address| (address.to_owned(), Row::new()))
        .into();
        let reasons: Vec<_> = check_plan(&plan, &allowed, &BTreeMap::new())
            .unwrap()
            .into_iter()
            .map(|change| (change.resource, change.reason))
            .collect();
        assert_eq!(
            reasons,
            [
                (
                    registration.to_owned(),
                    Some("credential changed".to_owned())
                ),
                (
                    "openshell_sandbox.assistant".to_owned(),
                    Some(format!("attached credential changed: {registration}"))
                ),
                // Replaced for another trigger, such as its agent configuration.
                ("openshell_sandbox.reader".to_owned(), None),
            ]
        );
    }
    fn filesystem_policy_fixture(
        read_only: &[&str],
        read_write: &[&str],
        include_workdir: bool,
    ) -> String {
        json!({
            "explicit": {
                "version": 1,
                "filesystem_policy": {
                    "read_only": read_only,
                    "read_write": read_write,
                    "include_workdir": include_workdir
                },
                "network_policies": {}
            },
            "managed": []
        })
        .to_string()
    }
    #[test]
    fn a_sandbox_replacement_reports_expanded_filesystem_write_grants() {
        let address = "openshell_sandbox.assistant";

        let plan: Plan = serde_json::from_value(json!({
            "resource_changes": [{
                "mode": "managed",
                "address": address,
                "change": {
                    "actions": ["delete", "create"],
                    "before": {
                        "policy_json": filesystem_policy_fixture(&["/data"], &["/work"], false)
                    },
                    "after": {
                        "policy_json": filesystem_policy_fixture(&[], &["/work", "/data"], false)
                    }
                }
            }]
        }))
        .unwrap();

        let allowed: BTreeMap<String, Row> = [(address.to_owned(), Row::new())].into();

        let changes = check_plan(&plan, &allowed, &BTreeMap::new()).unwrap();

        assert_eq!(
            changes[0].reason.as_deref(),
            Some("declared filesystem write grants expanded")
        );
    }
    #[test]
    fn filesystem_write_grants_handle_edge_cases() {
        type GrantCase<'a> = (&'a str, &'a [&'a str], &'a [&'a str], bool, bool, bool);

        let cases: &[GrantCase<'_>] = &[
            ("unchanged", &["/data"], &["/data"], false, false, false),
            (
                "narrower",
                &["/data"],
                &["/data/reports"],
                false,
                false,
                false,
            ),
            (
                "broader",
                &["/data/reports"],
                &["/data"],
                false,
                false,
                true,
            ),
            ("sibling", &["/data"], &["/data-backup"], false, false, true),
            ("removed", &["/data"], &[], false, false, false),
            ("added", &[], &["/data"], false, false, true),
            ("workdir enabled", &[], &[], false, true, true),
            ("workdir disabled", &[], &[], true, false, false),
        ];

        for &(name, old, new, old_workdir, new_workdir, expected) in cases {
            let change: ResourceChange = serde_json::from_value(json!({
                "mode": "managed",
                "address": "openshell_sandbox.assistant",
                "change": {
                    "actions": ["delete", "create"],
                    "before": {
                        "policy_json": filesystem_policy_fixture(&[], old, old_workdir)
                    },
                    "after": {
                        "policy_json": filesystem_policy_fixture(&[], new, new_workdir)
                    }
                }
            }))
            .unwrap();

            assert_eq!(
                filesystem_write_grants_expanded(&change),
                expected,
                "case: {name}"
            );
        }
    }
    #[test]
    fn filesystem_write_grants_skip_uncomparable_policies() {
        let baseline = json!({
            "mode": "managed",
            "address": "openshell_sandbox.assistant",
            "change": {
                "actions": ["delete", "create"],
                "before": {"policy_json": filesystem_policy_fixture(&[], &["/work"], false)},
                "after": {"policy_json": filesystem_policy_fixture(&[], &["/work", "/data"], false)}
            }
        });

        let cases = [
            (
                "APF before",
                "/change/before/policy_authority",
                json!("apf"),
            ),
            ("APF after", "/change/after/policy_authority", json!("apf")),
            (
                "unknown policy",
                "/change/after_unknown",
                json!({"policy_json": true}),
            ),
            (
                "unknown authority",
                "/change/after_unknown",
                json!({"policy_authority": true}),
            ),
            ("unknown state", "/change/after_unknown", json!(true)),
            (
                "malformed before",
                "/change/before/policy_json",
                json!("invalid"),
            ),
            (
                "malformed after",
                "/change/after/policy_json",
                json!("invalid"),
            ),
            (
                "implicit policy",
                "/change/before/policy_json",
                json!(json!({"explicit": null, "managed": []}).to_string()),
            ),
            (
                "implicit filesystem",
                "/change/before/policy_json",
                json!(
                    json!({
                        "explicit": {"version": 1, "network_policies": {}},
                        "managed": []
                    })
                    .to_string()
                ),
            ),
            ("creation", "/change/before", Value::Null),
            ("deletion", "/change/after", Value::Null),
            ("no-op", "/change/actions", json!(["no-op"])),
            ("deposed", "/deposed", json!("old")),
        ];

        let control: ResourceChange = serde_json::from_value(baseline.clone()).unwrap();

        assert!(filesystem_write_grants_expanded(&control));

        for (name, pointer, value) in cases {
            let mut raw = baseline.clone();
            let (parent, key) = pointer.rsplit_once('/').unwrap();

            raw.pointer_mut(parent)
                .unwrap()
                .as_object_mut()
                .unwrap()
                .insert(key.to_owned(), value);

            let change: ResourceChange = serde_json::from_value(raw).unwrap();

            assert!(!filesystem_write_grants_expanded(&change), "case: {name}");
        }
    }
    #[test]
    fn filesystem_expansion_preserves_existing_replacement_reason() {
        let address = "openshell_sandbox.assistant";

        let plan: Plan = serde_json::from_value(json!({
            "resource_changes": [{
                "mode": "managed",
                "address": address,
                "change": {
                    "actions": ["delete", "create"],
                    "before": {
                        "exited": "ContainerExited",
                        "policy_json": filesystem_policy_fixture(&[], &["/work"], false)
                    },
                    "after": {
                        "policy_json": filesystem_policy_fixture(&[], &["/work", "/data"], false)
                    }
                }
            }]
        }))
        .unwrap();

        let allowed: BTreeMap<String, Row> = [(address.to_owned(), Row::new())].into();

        let changes = check_plan(&plan, &allowed, &BTreeMap::new()).unwrap();

        assert_eq!(
            changes[0].reason.as_deref(),
            Some("sandbox exited: ContainerExited; declared filesystem write grants expanded")
        );
    }
    fn planned(actions: &[&str], before: Value, after: Value) -> Plan {
        serde_json::from_value(json!({"resource_changes":[{
            "mode":"managed", "address":ADDRESS,
            "change":{"actions":actions, "before":before, "after":after}
        }]}))
        .unwrap()
    }

    #[test]
    fn a_bound_helm_release_cannot_be_replaced_recreated_or_removed_during_apply() {
        let (allowed, bindings, values) = saved();
        assert!(!disposable(ADDRESS));
        assert!(!reconstructible(ADDRESS));
        for actions in [
            vec!["delete"],
            vec!["create"],
            vec!["delete", "create"],
            vec!["create", "delete"],
            vec!["forget"],
        ] {
            let plan = planned(&actions, values.clone(), values.clone());
            assert!(
                check_plan(&plan, &allowed, &bindings).is_err(),
                "{actions:?}"
            );
        }
        let create = planned(&["create"], Value::Null, values.clone());
        assert!(check_plan(&create, &allowed, &BTreeMap::new()).is_ok());
        let unchanged = planned(&["no-op"], values.clone(), values);
        assert!(
            check_plan(&unchanged, &allowed, &bindings)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn a_helm_plan_rejects_namespace_or_chart_drift_before_apply_or_destroy() {
        let (allowed, bindings, values) = saved();
        for field in ["id", "name", "namespace", "chart"] {
            let mut changed = values.clone();
            changed[field] = json!("substituted");
            let update = planned(&["update"], changed.clone(), values.clone());
            assert!(check_plan(&update, &allowed, &bindings).is_err(), "{field}");
            let delete = planned(&["delete"], changed, Value::Null);
            assert!(
                check_destroy_plan(&delete, &allowed, &bindings, &BTreeSet::new()).is_err(),
                "{field}"
            );
        }
    }

    #[test]
    fn a_helm_update_cannot_change_the_retained_release_identity() {
        let (allowed, bindings, values) = saved();
        for field in ["name", "namespace", "chart"] {
            let mut after = values.clone();
            after[field] = json!("substituted");
            let plan = planned(&["update"], values.clone(), after);
            assert!(check_plan(&plan, &allowed, &bindings).is_err(), "{field}");
        }
    }

    #[test]
    fn partial_helm_destroy_requires_confirmed_absence_of_the_saved_release() {
        let (mut allowed, mut bindings, values) = saved();
        let delete = planned(&["delete"], values.clone(), Value::Null);
        assert_eq!(
            check_destroy_plan(&delete, &allowed, &bindings, &BTreeSet::new())
                .unwrap()
                .len(),
            1
        );
        let auth_address = "openshell_kubernetes_auth.runtime";
        let auth = json!({"id":"auth-uid", "spec":"retained-auth-spec"});
        allowed.insert(
            auth_address.into(),
            [("spec".into(), "retained-auth-spec".into())].into(),
        );
        bindings.insert(
            auth_address.into(),
            serde_json::from_value(auth.clone()).unwrap(),
        );
        let absent = |before: Value, release_present: Value| -> Plan {
            let mut before_auth = auth.clone();
            before_auth["release_present"] = release_present;
            serde_json::from_value(json!({"resource_drift":[{
                "mode":"managed", "address":ADDRESS,
                "change":{"actions":["delete"], "before":before, "after":null}
            }], "resource_changes":[{
                "mode":"managed", "address":auth_address,
                "change":{"actions":["delete"], "before":before_auth, "after":null}
            }]}))
            .unwrap()
        };
        assert_eq!(
            check_destroy_plan(
                &absent(values.clone(), json!("false")),
                &allowed,
                &bindings,
                &BTreeSet::new()
            )
            .unwrap()
            .len(),
            1,
            "only the separately owned authentication resource remains to delete",
        );
        for release_present in [json!("true"), Value::Null, json!("unknown"), json!(false)] {
            assert!(
                check_destroy_plan(
                    &absent(values.clone(), release_present),
                    &allowed,
                    &bindings,
                    &BTreeSet::new()
                )
                .is_err(),
                "native Helm absence requires the authentication resource's confirmed string false",
            );
        }
        let absent_without_auth: Plan = serde_json::from_value(json!({"resource_drift":[{
            "mode":"managed", "address":ADDRESS,
            "change":{"actions":["delete"], "before":values, "after":null}
        }]}))
        .unwrap();
        assert!(
            check_destroy_plan(&absent_without_auth, &allowed, &bindings, &BTreeSet::new())
                .is_err()
        );
        let empty: Plan = serde_json::from_value(json!({})).unwrap();
        assert!(check_destroy_plan(&empty, &allowed, &bindings, &BTreeSet::new()).is_err());
        for field in ["id", "namespace", "chart"] {
            let mut changed = values.clone();
            changed[field] = json!("substituted");
            assert!(
                check_destroy_plan(
                    &absent(changed, json!("false")),
                    &allowed,
                    &bindings,
                    &BTreeSet::new()
                )
                .is_err(),
                "{field}"
            );
        }
    }

    #[test]
    fn a_null_helm_noop_cannot_discard_a_saved_release_binding() {
        let (allowed, bindings, _) = saved();
        let lost = planned(&["no-op"], Value::Null, Value::Null);
        assert!(check_destroy_plan(&lost, &allowed, &bindings, &BTreeSet::new()).is_err());
    }
}

#[cfg(test)]
mod kubernetes_replacement_tests {
    use super::*;

    /// A create that reported a later failure leaves a tainted object, so the
    /// next OpenTofu plan proposes replacing it. `check_plan` must reject that
    /// plan so that apply cannot delete the platform. The test calls the check
    /// through the runtime stage's entry point, not the stage, and destroy
    /// plans use `check_destroy_plan` instead.
    #[test]
    fn a_saved_plan_that_replaces_a_bound_kubernetes_platform_resource_is_rejected() {
        let (document, generations) = super::super::tests::kubernetes_context();
        let targets: Vec<_> = crate::compile::runtime_targets(&document, &generations)
            .unwrap()
            .into_iter()
            .filter(|target| !target.address.starts_with("data."))
            .collect();
        for platform in [
            "openshell_kubernetes_storage.runtime",
            "openshell_kubernetes_auth.runtime",
            "openshell_kubernetes_gateway.runtime",
        ] {
            assert!(
                targets.iter().any(|target| target.address == platform),
                "{platform} is not a runtime target: {targets:?}"
            );
        }
        let expected = allowed(&targets);
        let before = |target: &Target| {
            let mut values = serde_json::to_value(&target.values).unwrap();
            values["id"] = json!(format!("physical-{}", target.kind));
            values
        };
        let bindings: BTreeMap<String, StateBinding> = targets
            .iter()
            .map(|target| {
                let binding = serde_json::from_value(before(target)).unwrap();
                (target.address.clone(), binding)
            })
            .collect();
        let planned = |replaced: Option<(&str, [&str; 2])>| -> Plan {
            let changes: Vec<_> = targets
                .iter()
                .map(|target| {
                    let actions = match replaced {
                        Some((address, actions)) if address == target.address => actions.to_vec(),
                        _ => vec!["no-op"],
                    };
                    json!({"mode":"managed", "address":target.address, "change":{
                        "actions":actions, "before":before(target), "after":before(target)
                    }})
                })
                .collect();
            serde_json::from_value(json!({"resource_changes": changes})).unwrap()
        };
        let accepted = crate::deployment::plan::check_plan(&planned(None), &expected, &bindings);
        assert!(
            accepted.as_ref().is_ok_and(Vec::is_empty),
            "a plan with no changes must be accepted: {accepted:?}"
        );
        for target in &targets {
            for actions in [["delete", "create"], ["create", "delete"]] {
                let plan = planned(Some((&target.address, actions)));
                let result = crate::deployment::plan::check_plan(&plan, &expected, &bindings);
                assert!(
                    matches!(
                        result,
                        Err(Error::Conflict(
                            "plan would remove, replace, or duplicate a resource"
                        ))
                    ),
                    "{} {actions:?} must be rejected, got {result:?}",
                    target.address
                );
            }
        }
    }
}

#[cfg(test)]
pub(super) mod discovery_tests {
    use super::*;
    use crate::discovery::{
        EngineObservation, FabricObservation, GatewayObservation, ObservationStatus,
    };

    /// The deferrals a plan reports, as `plan` and `apply` compute them.
    pub(in crate::deployment) fn deferred(plan: &Plan) -> Vec<String> {
        let report = plan
            .discovery_report(&BTreeSet::new(), &BTreeMap::new(), &BTreeSet::new())
            .unwrap();
        plan.discovery_deferred(&report)
    }

    pub(in crate::deployment) fn encoded(observation: impl serde::Serialize) -> String {
        serde_json::to_string(&observation).unwrap()
    }

    pub(in crate::deployment) fn available_engine() -> EngineObservation {
        EngineObservation {
            status: ObservationStatus::Available,
            ..EngineObservation::unknown("")
        }
    }

    pub(in crate::deployment) fn gateway(compatible: bool) -> GatewayObservation {
        GatewayObservation {
            status: ObservationStatus::Available,
            compatible: Some(compatible),
            ..GatewayObservation::unknown("")
        }
    }

    #[test]
    fn an_unknown_discovery_output_cannot_make_the_plan_complete() {
        let plan: Plan = serde_json::from_value(json!({
            "planned_values": {"outputs": {"discovery": {"sensitive": false}}}
        }))
        .unwrap();
        assert!(!deferred(&plan).is_empty());
    }

    #[test]
    fn unknown_and_absent_image_evidence_remain_unresolved_without_exposing_raw_diagnostics() {
        let absent = FabricObservation {
            status: ObservationStatus::Unavailable,
            ..FabricObservation::unknown("")
        };
        let plan: Plan = serde_json::from_value(json!({
            "planned_values": {"outputs": {"discovery": {"value": {
                "engine": encoded(available_engine()),
                "sandbox_0": encoded(FabricObservation::unknown("secret-sentinel")),
                "sandbox_1": encoded(absent)
            }}}}
        }))
        .unwrap();
        let deferred = deferred(&plan);
        assert_eq!(deferred.len(), 2);
        assert!(deferred.iter().all(|message| message.contains("Fabric")));
        assert!(!format!("{deferred:?}").contains("secret-sentinel"));
    }

    #[test]
    fn an_image_the_engine_does_not_hold_is_reported_absent_once() {
        let absent = FabricObservation {
            status: ObservationStatus::Unavailable,
            ..FabricObservation::unknown("")
        };
        // The read that waits for the pull is unknown until apply.
        let plan: Plan = serde_json::from_value(json!({
            "planned_values": {"outputs": {"discovery": {"value": {
                "engine": encoded(available_engine()),
                "sandbox_assistant": encoded(absent),
                "sandbox_assistant_acquired": null,
                "sandbox_other": encoded(FabricObservation::unknown("no label"))
            }}}}
        }))
        .unwrap();
        let deferred = deferred(&plan);
        let [absent, unknown] = deferred.as_slice() else {
            panic!("expected one message per sandbox: {deferred:?}");
        };
        assert!(absent.contains("not on the selected engine"), "{absent}");
        assert!(
            absent.contains("build.md#building-agent-images"),
            "{absent}"
        );
        assert!(!absent.contains("metadata"), "{absent}");
        assert!(
            unknown.contains("provider has not verified the selected image's Fabric capabilities")
        );
    }

    /// A sandbox whose placeholder digest configuration reports loses its
    /// image reads' deferrals, which would say that apply pulls it; another
    /// sandbox's absent image keeps them. (#15321)
    #[test]
    fn skipped_image_reads_drop_only_their_own_deferrals() {
        let absent = || FabricObservation {
            status: ObservationStatus::Unavailable,
            ..FabricObservation::unknown("")
        };
        let plan: Plan = serde_json::from_value(json!({
            "planned_values": {"outputs": {"discovery": {"value": {
                "engine": encoded(available_engine()),
                "sandbox_assistant": encoded(absent()),
                "sandbox_assistant_acquired": null,
                "sandbox_released": encoded(absent()),
                "sandbox_released_acquired": null
            }}}}
        }))
        .unwrap();
        let report = plan
            .discovery_report(&BTreeSet::new(), &BTreeMap::new(), &BTreeSet::new())
            .unwrap();
        assert_eq!(report.deferred().len(), 2, "{:?}", report.deferred());
        let skipped = BTreeSet::from(["sandbox_assistant".to_owned()]);
        let deferred = report.deferred_except(&skipped);
        let [released] = deferred.as_slice() else {
            panic!("expected only the other sandbox's deferral: {deferred:?}");
        };
        assert!(released.contains("Apply pulls it"), "{released}");
    }

    /// OpenTofu omits an output that is partly unknown, and keeps the reads
    /// it made while planning in prior_state rather than planned_values.
    #[test]
    fn reads_made_while_planning_are_reported_when_the_output_waits_for_apply() {
        let absent = FabricObservation {
            status: ObservationStatus::Unavailable,
            ..FabricObservation::unknown("")
        };
        let plan: Plan = serde_json::from_value(json!({
            "planned_values": {
                "outputs": {"discovery": {"sensitive": false}},
                "root_module": {"resources": [{
                    "mode": "data",
                    "address": "data.fabric_harnesses.sandbox_assistant_acquired",
                    "values": {}
                }]}
            },
            "prior_state": {"values": {"root_module": {"resources": [
                {
                    "mode": "data",
                    "address": "data.host_engine.current",
                    "values": {"engine_json": encoded(available_engine())}
                },
                {
                    "mode": "data",
                    "address": "data.fabric_harnesses.sandbox_assistant",
                    "values": {"observation_json": encoded(absent)}
                }
            ]}}}
        }))
        .unwrap();
        let deferred = deferred(&plan);
        let [absent] = deferred.as_slice() else {
            panic!("expected only the absent image: {deferred:?}");
        };
        assert!(absent.contains("not on the selected engine"), "{absent}");
    }
}

#[cfg(test)]
mod reporting_tests {
    use super::*;
    #[test]
    fn inventory_reports_validated_actions_and_retention_without_copying_private_state() {
        let plan:Plan=serde_json::from_value(json!({"resource_changes":[{"mode":"managed","address":"openshell_gateway_storage.runtime","change":{"actions":["no-op"],"before":{"id":"PRIVATE_SENTINEL","spec":"PRIVATE_SENTINEL"},"after":{"id":"PRIVATE_SENTINEL"}}}],"resource_drift":[{"mode":"managed","address":"openshell_gateway_storage.runtime","change":{"actions":["update"],"before":{},"after":{}}}]})).unwrap();
        let report = plan
            .discovery_report(
                &BTreeSet::from(["openshell_gateway_storage.runtime".into()]),
                &BTreeMap::new(),
                &BTreeSet::from(["openshell_gateway_storage.runtime".into()]),
            )
            .unwrap();
        assert_eq!(report.resources.len(), 1);
        assert!(report.resources[0].existed);
        assert!(report.resources[0].drifted);
        assert!(report.resources[0].retained);
        assert!(!report.resources[0].reuse_planned);
        assert!(
            !serde_json::to_string(&report)
                .unwrap()
                .contains("PRIVATE_SENTINEL")
        );
    }
    #[test]
    fn unknown_gateway_preserves_hardware_deferrals() {
        use super::discovery_tests::{deferred, encoded};
        let hardware = encoded(crate::hardware_discovery::HardwareObservation::unknown());
        let plan:Plan=serde_json::from_value(json!({"planned_values":{"outputs":{"discovery":{"sensitive":false}},"root_module":{"resources":[{"address":"data.host_engine.target_0","values":{"observation_json":hardware}},{"address":"data.openshell_gateway.current","values":{"observation_json":null}}]}}})).unwrap();
        let messages = deferred(&plan);
        assert!(messages.iter().any(|message| message.contains("hardware")));
        assert!(messages.iter().any(|message| message.contains("Gateway")));
    }
}

#[cfg(test)]
mod nested_discovery_tests {
    use super::*;
    #[test]
    fn a_readable_image_is_not_a_verified_fabric_configuration() {
        use super::discovery_tests::{deferred, encoded, gateway};
        use crate::fabric_capabilities::{CompatibilityReport, Support};
        let readable = crate::discovery::FabricObservation {
            status: crate::discovery::ObservationStatus::Available,
            compatibility: Some(CompatibilityReport {
                status: Support::Unknown,
                adapter_id: None,
                checks: Vec::new(),
            }),
            ..crate::discovery::FabricObservation::unknown("")
        };
        let plan:Plan=serde_json::from_value(json!({"planned_values":{"outputs":{"discovery":{"value":{"sandbox_0":encoded(readable),"gateway":encoded(gateway(false))}}}}})).unwrap();
        let deferred = deferred(&plan);
        assert_eq!(deferred.len(), 2);
        assert!(deferred.iter().any(|message| message.contains("Fabric")));
        assert!(deferred.iter().any(|message| message.contains("Gateway")));
    }
}

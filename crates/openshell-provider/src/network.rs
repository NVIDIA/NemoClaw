// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use super::*;
use nemoclaw_openshell::policy::ExplicitPolicy;
pub(super) use nemoclaw_openshell::runtime::ClusterGrants;

pub(super) fn policy_input(
    row: &Row,
) -> Result<nemoclaw_openshell::runtime::PolicyInput, ObservationError> {
    serde_json::from_str(
        row.get(nemoclaw_openshell::fields::sandbox::POLICY_JSON)
            .ok_or(ObservationError::Incomplete)?,
    )
    .map_err(|_| ObservationError::Query)
}

pub(super) fn granted_row_policy(
    row: &Row,
    grants: &ClusterGrants,
) -> Result<proto::SandboxPolicy, ObservationError> {
    agent::launch(row)?.granted_policy(&policy_input(row)?, grants)
}

pub(super) fn recorded_grants(
    input: &nemoclaw_openshell::runtime::PolicyInput,
    policy: &proto::SandboxPolicy,
) -> Result<ClusterGrants, ObservationError> {
    input
        .cluster_grants
        .iter()
        .map(|name| {
            let rule = policy
                .network_policies
                .get(name)
                .ok_or(ObservationError::BindingMismatch)?;
            if rule.endpoints.len() != 1 {
                return Err(ObservationError::BindingMismatch);
            }
            Ok((name.clone(), rule.endpoints[0].allowed_ips.clone()))
        })
        .collect()
}

/// Whether a loaded policy keeps every declared rule. OpenShell adds paths of
/// its own when it loads a policy; they're accepted here, and the loaded
/// revision's recorded hash pins them, so NemoClaw keeps no copy of them.
pub(super) fn loaded_policy_contains(
    loaded: &proto::SandboxPolicy,
    expected: &str,
) -> Result<bool, ObservationError> {
    // Exactly as declared, with nothing added.
    if policy_json(loaded)? == expected {
        return Ok(true);
    }
    let input: ExplicitPolicy =
        serde_json::from_str(expected).map_err(|_| ObservationError::Query)?;
    let declared = input.to_proto().map_err(|_| ObservationError::Query)?;
    let Some(observed) = &loaded.filesystem else {
        return Ok(false);
    };
    let filesystem = declared
        .filesystem
        .clone()
        .unwrap_or(proto::FilesystemPolicy {
            include_workdir: true,
            ..Default::default()
        });
    // Each declared path stays in its own list, so a read-only path made
    // writable is a difference.
    if observed.include_workdir != filesystem.include_workdir
        || !filesystem
            .read_only
            .iter()
            .all(|path| observed.read_only.contains(path))
        || !filesystem
            .read_write
            .iter()
            .all(|path| observed.read_write.contains(path))
    {
        return Ok(false);
    }
    // Everything else must be exactly as declared.
    let mut comparable = loaded.clone();
    comparable.filesystem.clone_from(&declared.filesystem);
    Ok(policy_json(&comparable)? == policy_json(&declared)?)
}

/// The settings a sandbox starts with, which OpenShell never changes on a
/// running one: everything in its policy but its network rules and
/// middleware bindings.
pub(super) fn startup_settings(policy: &proto::SandboxPolicy) -> Result<String, ObservationError> {
    policy_json(&proto::SandboxPolicy {
        network_policies: Default::default(),
        network_middlewares: Default::default(),
        ..policy.clone()
    })
}

/// Whether a change to `field` replaces the sandbox. OpenShell changes a
/// running sandbox's network rules and middleware bindings in place, as
/// `openshell policy set` does, but applies the rest of its policy only when
/// it starts. So a policy change replaces the sandbox when it changes its
/// startup settings, when APF governs its policy, or when either policy isn't
/// known yet.
pub(super) fn policy_changes(
    field: &str,
    prior: &nemoclaw_tofu::State,
    proposed: &nemoclaw_tofu::State,
) -> bool {
    use tf_provider::value::Value;
    let startup = |state: &nemoclaw_tofu::State| -> Option<String> {
        let value = |field: &str| match state.get(field) {
            Some(Value::Value(value)) => Some(value.as_str()),
            Some(Value::Null) | None => Some(""),
            Some(Value::Unknown) => None,
        };
        if !value(crate::POLICY_AUTHORITY)?.is_empty() {
            return None;
        }
        let launch = nemoclaw_openshell::runtime::Launch::from_json(value(
            nemoclaw_openshell::fields::sandbox::LAUNCH_JSON,
        )?)
        .ok()?;
        let input =
            serde_json::from_str(value(nemoclaw_openshell::fields::sandbox::POLICY_JSON)?).ok()?;
        startup_settings(&launch.policy(&input).ok()?).ok()
    };
    field == nemoclaw_openshell::fields::sandbox::POLICY_JSON
        && match (startup(prior), startup(proposed)) {
            (Some(prior), Some(proposed)) => prior != proposed,
            _ => true,
        }
}

/// The policy that changes a running sandbox's network rules to `declared`'s:
/// `declared` with the filesystem paths of `loaded`, the policy the sandbox
/// holds now, so the new revision keeps the paths OpenShell added when the
/// sandbox started, as OpenShell's guide to `openshell policy set` asks. The
/// sandbox must hold `declared`'s other settings.
pub(super) fn updated_policy(
    loaded: &proto::SandboxPolicy,
    mut declared: proto::SandboxPolicy,
) -> Result<proto::SandboxPolicy, ObservationError> {
    let mut started = loaded.clone();
    started
        .network_policies
        .clone_from(&declared.network_policies);
    started
        .network_middlewares
        .clone_from(&declared.network_middlewares);
    if !loaded_policy_contains(&started, &policy_json(&declared)?)? {
        return Err(ObservationError::BindingMismatch);
    }
    declared.filesystem.clone_from(&loaded.filesystem);
    Ok(declared)
}

pub(super) fn row_policy(row: &Row) -> Result<proto::SandboxPolicy, ObservationError> {
    agent::launch(row)?.policy(&policy_input(row)?)
}

pub(super) fn validate_row_policy(row: &Row) -> Result<(), ObservationError> {
    row_policy(row).map(|_| ())
}

/// A sandbox's inputs that OpenShell would refuse, checked when planning once
/// they're known, even while its owner or generation are still to be
/// generated: the registrations it attaches, and its policy, merged with the
/// launch's as creation merges them, against OpenShell's pinned validator.
pub(super) fn validate_sandbox_inputs(
    known: &Row,
    unknown: &[&str],
) -> Result<(), nemoclaw_tofu::InputError> {
    use nemoclaw_openshell::fields::sandbox;
    use nemoclaw_tofu::InputError;
    let given = |field: &str| {
        known
            .get(field)
            .filter(|value| !value.is_empty() && !unknown.contains(&field))
    };
    if let Some(names) = given(sandbox::PROVIDER_NAMES_JSON) {
        let limit = nemoclaw_openshell::SANDBOX_PROVIDERS;
        if serde_json::from_str::<Vec<serde_json::Value>>(names)
            .is_ok_and(|names| names.len() > limit)
        {
            return Err(InputError::at(
                sandbox::PROVIDER_NAMES_JSON,
                format!("OpenShell attaches at most {limit} registrations to one sandbox"),
            ));
        }
        inference::provider_names(names).map_err(|_| {
            InputError::at(
                sandbox::PROVIDER_NAMES_JSON,
                "providers must not attach a registration twice",
            )
        })?;
    }
    let Some(encoded) = given(sandbox::POLICY_JSON) else {
        return Ok(());
    };
    let input: nemoclaw_openshell::runtime::PolicyInput =
        serde_json::from_str(encoded).map_err(|_| {
            InputError::at(sandbox::POLICY_JSON, "policy is not a valid sandbox policy")
        })?;
    // Managed grants are named in OpenShell's policy, so their names must be
    // unique.
    if input.has_duplicate_grant() {
        return Err(InputError::at(
            sandbox::POLICY_JSON,
            "policy grants must have unique names",
        ));
    }
    // The launch's policy applies unless the sandbox authors one.
    let Some(launch) = given(sandbox::LAUNCH_JSON) else {
        return Ok(());
    };
    let launch = nemoclaw_openshell::runtime::Launch::from_json(launch).map_err(|_| {
        InputError::at(
            sandbox::LAUNCH_JSON,
            "launch_json is not a valid launch: a command, environment, policy, and absolute executables",
        )
    })?;
    let policy = launch.merged_policy(&input).map_err(|_| {
        InputError::at(
            sandbox::POLICY_JSON,
            "policy grants must not take the name of a network rule the policy declares",
        )
    })?;
    policy.to_proto().map_err(|error| {
        // The authored explicit policy replaces the launch's; managed grants
        // join either.
        if input.explicit.is_some() {
            InputError::at(sandbox::POLICY_JSON, error.to_string()).within(&["explicit"])
        } else if !input.managed.is_empty() {
            InputError::at(sandbox::POLICY_JSON, error.to_string()).within(&["managed"])
        } else {
            InputError::at(sandbox::LAUNCH_JSON, error.to_string())
        }
    })?;
    Ok(())
}

#[cfg(test)]
mod grant_name_tests {
    use super::validate_sandbox_inputs;
    use serde_json::json;

    fn row(managed: serde_json::Value) -> nemoclaw_tofu::Row {
        [(
            "policy_json".to_owned(),
            json!({"explicit": null, "managed": managed}).to_string(),
        )]
        .into()
    }

    fn grant(name: &str) -> serde_json::Value {
        json!({"name": name, "endpoints": [{"host": "api.example.com", "port": 443}], "binaries": []})
    }

    #[test]
    fn grants_need_unique_names() {
        assert!(
            validate_sandbox_inputs(&row(json!([grant("model"), grant("search")])), &[]).is_ok()
        );
        let error = validate_sandbox_inputs(&row(json!([grant("model"), grant("model")])), &[])
            .unwrap_err();
        assert_eq!(
            error,
            nemoclaw_tofu::InputError::at("policy_json", "policy grants must have unique names")
        );
        // Unknown policies are checked once known.
        assert!(
            validate_sandbox_inputs(
                &row(json!([grant("model"), grant("model")])),
                &["policy_json"]
            )
            .is_ok()
        );
    }
}

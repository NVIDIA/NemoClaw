// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
mod podman;
pub use nemoclaw_docker::{ensure_storage, observe_storage};
pub use nemoclaw_sdk::managed::*;
mod observation;
pub use observation::*;
mod backend;
pub(crate) use backend::service_engine;
mod gateway_storage;
mod keys;
mod mutation;
#[cfg(test)]
mod planning_tests;
pub use backend::{ManagedBackend, connection_endpoint, runtime_engine};

/// Managed gateway resources and their planning rules.
pub(crate) fn definitions() -> [crate::Definition; 2] {
    use crate::{Definition, carry_prior, rerun_when_stopped};
    let definition = |kind, fields: &[&'static str], mutable: &[&'static str]| {
        let optional: Vec<_> = ["image_pull_policy", CONFIG_ATTRIBUTE, TELEMETRY_ATTRIBUTE]
            .into_iter()
            .filter(|attribute| fields.contains(attribute))
            .collect();
        let fields: Vec<_> = GATEWAY_ATTRIBUTES.iter().chain(fields).copied().collect();
        // Omitting image_pull_policy selects the runtime's default policy, not
        // the previous selection.
        Definition::new(kind, &fields, mutable)
            .optional(&optional)
            .reset_when_omitted(&optional)
            .validate_attribute(|attribute, value| {
                check_gateway_attribute(attribute, value).map_err(Into::into)
            })
            .generated("owner", nemoclaw_backend::generate_owner)
            .generated("generation", nemoclaw_backend::generate_generation)
    };
    [
        definition(
            GATEWAY_KIND,
            &[
                "running",
                "image_pull_policy",
                CONFIG_ATTRIBUTE,
                TELEMETRY_ATTRIBUTE,
            ],
            &["running", "image_pull_policy"],
        )
        .computed("running", rerun_when_stopped)
        // Let OpenTofu record deletion before recreation, retaining storage
        // and recovery across a lost reply at either commit point.
        .computed("storage_migration", crate::replace_when_observed)
        .optional(&["storage_migration"])
        .replace_on_change(&["storage_migration"]),
        // Docker gateway data does not depend on the listen endpoint.
        definition(
            GATEWAY_STORAGE_KIND,
            &["image_pull_policy"],
            &["image_pull_policy"],
        )
        .optional(&["endpoint"])
        .reset_when_omitted(&["endpoint"])
        .computed("data_path", carry_prior)
        .computed("mountpoint", carry_prior),
    ]
}

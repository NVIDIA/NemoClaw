// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! The deployment's identity in its OpenTofu state.
//!
//! A `terraform_data` resource in the deployment's graph keeps the resource
//! generations and engine facts, so a state that outlives `intent.json` still
//! names the deployment's objects. It is bookkeeping: plan doesn't report it,
//! and destroy keeps it with the retained storage the generations name.

use crate::{Error, compile::Generations};
use serde::{Deserialize, Serialize};

/// The identity resource's address in a deployment's graph.
pub(crate) const ADDRESS: &str = "terraform_data.identity";

/// What the identity resource keeps, as JSON in its `input`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Identity {
    pub generations: Generations,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docker_desktop: Option<bool>,
}

impl Identity {
    /// Declare the resource that keeps this identity in `graph`.
    pub fn declare(&self, graph: &mut serde_json::Value) -> Result<(), Error> {
        let input = serde_json::to_string(self)
            .map_err(|_| Error::State("cannot serialize the deployment identity"))?;
        graph["resource"]["terraform_data"]["identity"] = serde_json::json!({ "input": input });
        Ok(())
    }

    /// The identity a state's resource keeps in its `input`.
    pub fn parse(input: &str) -> Result<Self, Error> {
        serde_json::from_str(input).map_err(|_| {
            Error::State("the deployment identity in OpenTofu state is unreadable; retain state for recovery")
        })
    }
}

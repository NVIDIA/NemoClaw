// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

//! Portable authoring shortcuts. Saved deployments contain ordinary named grants.

use nemoclaw_sdk::config::Grant;

use serde::Deserialize;
use std::sync::LazyLock;

#[derive(Debug, Deserialize)]
pub struct NetworkPreset {
    pub name: String,
    pub description: String,
    pub grant: Grant,
}

/// Classic's portable endpoints, with executable paths for the v1 images.
pub fn network_presets() -> &'static [NetworkPreset] {
    static PRESETS: LazyLock<Vec<NetworkPreset>> = LazyLock::new(|| {
        [
            include_str!("network_presets/github.yaml"),
            include_str!("network_presets/npm.yaml"),
            include_str!("network_presets/pypi.yaml"),
            include_str!("network_presets/huggingface.yaml"),
            include_str!("network_presets/brave.yaml"),
            include_str!("network_presets/weather.yaml"),
            include_str!("network_presets/public-reference.yaml"),
        ]
        .into_iter()
        .map(|yaml| serde_saphyr::from_str(yaml).expect("bundled network preset"))
        .collect()
    });
    &PRESETS
}

/// A Classic network tier: the presets it starts the onboarding checklist with.
/// Saved deployments keep only the resulting grants, never the tier name.
#[derive(Debug)]
pub struct NetworkTier {
    pub name: &'static str,
    pub presets: &'static [&'static str],
}

/// Classic's tiers that fit in a sandbox's policy today. Open waits on #15363,
/// because its presets exceed the policy snapshot's size limit.
pub const NETWORK_TIERS: &[NetworkTier] = &[
    NetworkTier {
        name: "restricted",
        presets: &[],
    },
    NetworkTier {
        name: "balanced",
        presets: &["npm", "pypi", "huggingface", "brave"],
    },
    NetworkTier {
        name: "custom",
        presets: &[],
    },
];

/// The tier onboarding suggests when the template adds no access of its own.
pub const DEFAULT_NETWORK_TIER: &str = "balanced";

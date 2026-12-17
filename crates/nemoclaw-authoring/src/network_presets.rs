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

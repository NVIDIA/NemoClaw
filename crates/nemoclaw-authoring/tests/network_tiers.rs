// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use nemoclaw_authoring::{Capabilities, JourneyDefinition, NETWORK_TIERS, PartialDocument};
use nemoclaw_sdk::compile::{Generations, targets};
use serde_json::json;

/// OpenShell rejects an annotation value over this many bytes, and the
/// sandbox's policy input is stored in one (#15363).
const ANNOTATION_VALUE_LIMIT: usize = 8192;

#[test]
fn every_offered_tier_fits_the_sandbox_policy_annotation() {
    let capabilities = Capabilities::available();
    for example in [
        include_bytes!("../../../examples/onboarding/openclaw.yaml").as_slice(),
        include_bytes!("../../../examples/agents/fabric-hermes.yaml").as_slice(),
    ] {
        for tier in NETWORK_TIERS {
            let mut state =
                JourneyDefinition::new("tiers", PartialDocument::from_yaml(example).unwrap())
                    .ask(["network:tier", "network:presets"])
                    .start(&capabilities)
                    .unwrap();
            state
                .answer(&capabilities, "network:tier", Some(json!(tier.name)))
                .unwrap();
            let resolution = state.resolve(&capabilities).unwrap();
            let document = resolution
                .assessment()
                .document()
                .expect("the example is complete");
            let generations: Generations = ["workspace", "provider", "sandbox"]
                .map(|kind| (kind.into(), format!("{kind}-generation")))
                .into();
            let rows = targets(document, &generations).unwrap();
            let policy = &rows
                .iter()
                .find(|row| row.kind == "sandbox")
                .unwrap()
                .values["policy_json"];
            assert!(
                policy.len() <= ANNOTATION_VALUE_LIMIT,
                "the {} tier's policy input is {} bytes",
                tier.name,
                policy.len()
            );
        }
    }
}

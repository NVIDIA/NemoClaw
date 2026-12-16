// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use nemoclaw_e2e::image_runtime::{binding, policy};

#[test]
fn fabric_launch_serves_without_selecting_or_invoking_an_agent() {
    let binding = binding("fixture");
    // The sandbox serves Fabric's bridge; each operation names the agent.
    let launch = binding.launch("researcher").command;
    assert!(launch.ends_with(&["serve".into()]));
    assert!(!launch.iter().any(|arg| matches!(
        arg.as_str(),
        "invoke" | "probe" | "--message" | "--agent" | "researcher"
    )));
    let env = binding.environment();
    assert!(!env.contains_key("NEMOCLAW_AGENT_NAME"));
    assert_eq!(env["NEMOCLAW_ANONYMOUS_API_KEY"], "unused");
    for secret in ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "NVIDIA_API_KEY"] {
        assert!(!env.contains_key(secret));
    }
    assert!(!env.contains_key("NEMOCLAW_FABRIC_HARNESS"));
    assert!(!env.contains_key("MSWEA_COST_TRACKING"));
}

#[test]
fn default_policy_denies_undeclared_egress_and_keeps_programs_read_only() {
    let policy = policy();
    assert_eq!(policy.version, 1);
    assert_eq!(
        policy.landlock.as_ref().unwrap().compatibility,
        "best_effort"
    );
    assert!(policy.network_policies.is_empty());
    assert!(policy.network_middlewares.is_empty());
    let process = policy.process.unwrap();
    assert_eq!(process.run_as_user, "10001");
    assert_eq!(process.run_as_group, "10001");
    let filesystem = policy.filesystem.unwrap();
    assert!(!filesystem.include_workdir);
    assert!(filesystem.read_write.iter().any(|path| path == "/sandbox"));
    for protected in ["/usr", "/etc", "/opt"] {
        assert!(
            filesystem
                .read_only
                .iter()
                .any(|grant| std::path::Path::new(protected).starts_with(grant))
        );
        assert!(
            !filesystem
                .read_write
                .iter()
                .any(|grant| std::path::Path::new(protected).starts_with(grant)
                    || std::path::Path::new(grant).starts_with(protected)),
            "writable program directory: {protected}"
        );
    }
}

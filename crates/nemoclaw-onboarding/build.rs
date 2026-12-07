// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Generate one onboarding journey test per repository example.

use std::{
    env, fs,
    path::{Path, PathBuf},
};

#[path = "../test-support/examples.rs"]
mod examples;

fn main() {
    let root = Path::new(&env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("../../examples");
    println!("cargo:rerun-if-changed={}", root.display());
    let mut tests = String::new();
    for path in examples::deployment_files(&root, &[]) {
        let relative = path
            .strip_prefix(&root)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        let name: String = relative
            .trim_end_matches(".yaml")
            .trim_end_matches(".yml")
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();
        tests.push_str(&format!(
            "#[test]\nfn {name}() {{\n    super::example_reaches_review({relative:?});\n}}\n"
        ));
    }
    let output = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("example_journeys.rs");
    fs::write(output, tests).unwrap();
}

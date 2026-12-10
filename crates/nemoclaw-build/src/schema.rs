// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use nemoclaw_sdk::config::schema::{AGENT_SCHEMA_PATH, SCHEMA_PATH, agent_schema, input_schema};
use std::{fs, path::Path};
mod reference;
pub use reference::{render_agent_reference, render_reference};
pub const REFERENCE_PATH: &str = "docs/reference/configuration.md";

/// The deployment document's JSON Schema, as the repository and bundle hold it.
pub fn schema_bytes() -> Vec<u8> {
    pretty(&input_schema())
}

/// The agent definition file's JSON Schema, as the repository and bundle hold it.
pub fn agent_schema_bytes() -> Vec<u8> {
    pretty(&agent_schema())
}

fn pretty(schema: &serde_json::Value) -> Vec<u8> {
    let mut bytes = serde_json::to_vec_pretty(schema).expect("schema serialization");
    bytes.push(b'\n');
    bytes
}

pub fn generate(root: &Path, check: bool) -> Result<(), String> {
    let schema = input_schema();
    let agent = agent_schema();
    for schema in [&schema, &agent] {
        let unexplained = nemoclaw_sdk::config::schema::unexplained_rules(schema);
        if !unexplained.is_empty() {
            return Err(format!(
                "errors from these schema rules would show only a JSON Schema keyword; add an x-nemoclaw-error message: {}",
                unexplained.join(", ")
            ));
        }
    }
    let reference = format!(
        "{}\n{}",
        render_reference(&schema)?,
        render_agent_reference(&agent)?
    );
    generated_file(root, SCHEMA_PATH, &schema_bytes(), check)?;
    generated_file(root, AGENT_SCHEMA_PATH, &agent_schema_bytes(), check)?;
    generated_file(root, REFERENCE_PATH, reference.as_bytes(), check)
}

pub fn add_to_bundle(
    root: &Path,
    manifest: &mut nemoclaw_sdk::bundle::Manifest,
) -> Result<(), String> {
    for (path, bytes) in [
        (SCHEMA_PATH, schema_bytes()),
        (AGENT_SCHEMA_PATH, agent_schema_bytes()),
    ] {
        generated_file(root, path, &bytes, false)?;
        let hash =
            nemoclaw_sdk::bundle::hash_file(&root.join(path)).map_err(|error| error.to_string())?;
        manifest.files.insert(path.into(), hash);
    }
    Ok(())
}

fn generated_file(root: &Path, relative: &str, bytes: &[u8], check: bool) -> Result<(), String> {
    let path = root.join(relative);
    if check {
        if fs::read(&path).is_ok_and(|existing| existing == bytes) {
            Ok(())
        } else {
            Err(format!(
                "{relative} is missing or stale; run cargo run --locked -p nemoclaw-build -- schema"
            ))
        }
    } else {
        fs::create_dir_all(path.parent().ok_or("invalid generated path")?)
            .map_err(|error| format!("cannot create {relative}: {error}"))?;
        fs::write(path, bytes).map_err(|error| format!("cannot write {relative}: {error}"))
    }
}

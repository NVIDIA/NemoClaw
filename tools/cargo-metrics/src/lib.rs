// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

pub mod ast;
pub mod cargo_meta;
pub mod cli_output;
pub mod git_evo;
pub mod highlight;
pub mod model;
pub mod report;
pub mod server;
pub mod watch;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

#[derive(Debug, Clone)]
pub struct AnalysisConfig {
    pub workspace_path: PathBuf,
    pub title: Option<String>,
    pub include_git: bool,
    pub max_cochange_files: usize,
    pub extra_test_crates: HashSet<String>,
}

pub fn analyze(config: &AnalysisConfig) -> Result<model::Dataset, String> {
    let ws = cargo_meta::collect_cargo_metadata(&config.workspace_path)?;
    let repo_name = config.title.clone().unwrap_or_else(|| {
        ws.workspace_root
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("Rust Workspace")
            .to_string()
    });

    let ast_data = ast::analyze_workspace(&ws, &config.extra_test_crates);

    let git_data = if config.include_git {
        let file_to_crate: HashMap<String, String> = ast_data
            .files
            .iter()
            .map(|f| (f.path.clone(), f.crate_name.clone()))
            .collect();
        git_evo::collect_git_evolution(
            &ws.workspace_root,
            &file_to_crate,
            config.max_cochange_files,
        )
    } else {
        git_evo::GitEvolution::default()
    };

    Ok(model::build_dataset(
        repo_name,
        ws,
        ast_data,
        git_data,
        &config.extra_test_crates,
    ))
}

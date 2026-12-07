// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use std::path::{Path, PathBuf};

/// Find deployment documents, including the shared template beside the tenant inventory.
pub fn deployment_files(root: &Path, skip_directories: &[&str]) -> Vec<PathBuf> {
    fn visit(
        directory: &Path,
        inventory: &Path,
        skip_directories: &[&str],
        files: &mut Vec<PathBuf>,
    ) {
        for entry in std::fs::read_dir(directory).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            if path == inventory
                || skip_directories
                    .iter()
                    .any(|&name| entry.file_name() == name)
            {
                continue;
            }
            if path.is_dir() {
                visit(&path, inventory, skip_directories, files);
            } else if path
                .extension()
                .is_some_and(|ext| ext == "yaml" || ext == "yml")
            {
                files.push(path);
            }
        }
    }
    let inventory = root.join("platforms/kubernetes/multi-tenancy/tenants.yaml");
    let mut files = Vec::new();
    visit(root, &inventory, skip_directories, &mut files);
    files.sort();
    files
}

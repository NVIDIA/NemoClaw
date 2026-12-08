// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use std::path::{Path, PathBuf};

pub fn yaml_files(directory: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(directory).unwrap() {
        let entry = entry.unwrap();
        // Event aliases are covered through their canonical platform files.
        if entry.file_name() == "gtc-dc" {
            continue;
        }
        let path = entry.path();
        if entry.file_type().unwrap().is_dir() {
            files.extend(yaml_files(&path));
        } else if path
            .extension()
            .is_some_and(|ext| ext == "yaml" || ext == "yml")
        {
            files.push(path);
        }
    }
    files.sort();
    files
}

pub fn yaml_example_files(directory: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(directory).unwrap() {
        let entry = entry.unwrap();
        if entry.file_name() == "gtc-dc" {
            continue;
        }
        let path = entry.path();
        if entry.file_type().unwrap().is_dir() {
            files.extend(yaml_example_files(&path));
        } else if path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.ends_with(".yaml.example"))
        {
            files.push(path);
        }
    }
    files.sort();
    files
}

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::report::render_html_from_json;
use crate::server::ReportHandle;
use crate::{AnalysisConfig, analyze};
use notify_debouncer_mini::notify::RecursiveMode;
use notify_debouncer_mini::{DebounceEventResult, new_debouncer};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
pub struct SelfRebuildConfig {
    pub manifest_path: PathBuf,
    pub target_dir: PathBuf,
}

impl SelfRebuildConfig {
    pub fn binary_path(&self) -> PathBuf {
        self.target_dir.join("release").join("cargo-metrics")
    }
}

#[derive(Debug, Clone)]
pub struct WatchConfig {
    pub analysis: AnalysisConfig,
    pub output_path: PathBuf,
    pub template_path: Option<PathBuf>,
    pub self_rebuild: Option<SelfRebuildConfig>,
}

fn is_ignored_path(path: &Path) -> bool {
    for comp in path.components() {
        let s = comp.as_os_str().to_string_lossy();
        if matches!(s.as_ref(), "target" | "node_modules" | ".tools") {
            return true;
        }
    }
    let lossy = path.to_string_lossy();
    lossy.contains("/.git/objects/")
        || lossy.contains("/.git/logs/")
        || lossy.contains("\\.git\\objects\\")
        || lossy.contains("\\.git\\logs\\")
}

fn is_relevant_workspace_change(path: &Path) -> bool {
    if is_ignored_path(path) {
        return false;
    }
    if path.extension().and_then(|s| s.to_str()) == Some("rs") {
        return true;
    }
    if let Some(name) = path.file_name().and_then(|s| s.to_str())
        && (name == "Cargo.toml" || name == "HEAD")
    {
        return true;
    }
    let lossy = path.to_string_lossy();
    lossy.contains("/.git/refs/") || lossy.contains("\\.git\\refs\\")
}

fn is_tool_rust_change(path: &Path, tool_root: &Path) -> bool {
    if is_ignored_path(path) || !path.starts_with(tool_root) {
        return false;
    }
    if path.extension().and_then(|s| s.to_str()) == Some("rs") {
        return true;
    }
    path.file_name().and_then(|s| s.to_str()) == Some("Cargo.toml")
}

/// Spawns a background file watcher that:
/// 1. Recompiles & restarts `cargo-metrics` on `tools/cargo-metrics` Rust/Cargo edits.
/// 2. Hot-reloads the full page on `template.html` edits (no Rust recompile needed).
/// 3. Re-analyzes and pushes an in-place SSE data update on workspace `.rs`/`Cargo.toml`/git edits.
pub fn spawn_watcher(cfg: WatchConfig, handle: ReportHandle) -> Result<(), String> {
    let workspace_root = cfg
        .analysis
        .workspace_path
        .canonicalize()
        .unwrap_or_else(|_| cfg.analysis.workspace_path.clone());
    let canonical_tpl = cfg
        .template_path
        .as_ref()
        .and_then(|p| p.canonicalize().ok());
    let tool_root = cfg
        .self_rebuild
        .as_ref()
        .and_then(|sr| sr.manifest_path.parent())
        .and_then(|p| p.canonicalize().ok());

    let (tx, rx) = mpsc::channel::<DebounceEventResult>();
    let mut debouncer = new_debouncer(Duration::from_millis(450), tx)
        .map_err(|e| format!("failed to initialize file watcher: {e}"))?;

    debouncer
        .watcher()
        .watch(&workspace_root, RecursiveMode::Recursive)
        .map_err(|e| format!("failed to watch {}: {e}", workspace_root.display()))?;

    if let Some(tpl) = &canonical_tpl
        && !tpl.starts_with(&workspace_root)
        && let Some(parent) = tpl.parent()
    {
        let _ = debouncer
            .watcher()
            .watch(parent, RecursiveMode::NonRecursive);
    }

    if let Some(tr) = &tool_root
        && !tr.starts_with(&workspace_root)
    {
        let _ = debouncer.watcher().watch(tr, RecursiveMode::Recursive);
    }

    thread::spawn(move || {
        let _keep_alive = debouncer;

        while let Ok(res) = rx.recv() {
            let Ok(events) = res else {
                continue;
            };

            let mut tool_changed = false;
            let mut template_changed = false;
            let mut workspace_changed = false;

            for ev in events {
                let ev_canon = ev.path.canonicalize().unwrap_or_else(|_| ev.path.clone());
                if let Some(tpl) = &canonical_tpl
                    && &ev_canon == tpl
                {
                    template_changed = true;
                    continue;
                }
                if let Some(tr) = &tool_root
                    && is_tool_rust_change(&ev_canon, tr)
                {
                    tool_changed = true;
                    continue;
                }
                if is_relevant_workspace_change(&ev_canon) {
                    workspace_changed = true;
                }
            }

            if tool_changed && let Some(sr) = &cfg.self_rebuild {
                let t0 = Instant::now();
                println!("[watch] cargo-metrics source changed -> rebuilding...");
                let status = Command::new("cargo")
                    .args([
                        "build",
                        "--release",
                        "--locked",
                        "--target-dir",
                        &sr.target_dir.to_string_lossy(),
                        "--manifest-path",
                        &sr.manifest_path.to_string_lossy(),
                    ])
                    .status();
                match status {
                    Ok(s) if s.success() => {
                        println!(
                            "[watch] Rebuilt in {:.2}s -> restarting server on same port...",
                            t0.elapsed().as_secs_f64()
                        );
                        handle.request_restart();
                        break;
                    }
                    Ok(s) => eprintln!("[watch] Rebuild failed ({s}); keeping current server live"),
                    Err(e) => eprintln!("[watch] Failed to run cargo build: {e}"),
                }
                continue;
            }

            if template_changed && !workspace_changed {
                if let Some(tpl_path) = &canonical_tpl
                    && let Ok(tpl_src) = fs::read_to_string(tpl_path)
                {
                    let json = handle.current_json();
                    if let Ok(html) = render_html_from_json(&json, Some(&tpl_src)) {
                        let _ = fs::write(&cfg.output_path, &html);
                        let ver = handle.update(html, json, "page");
                        println!("[watch] Template updated -> full page reload (v{ver})");
                    }
                }
                continue;
            }

            if workspace_changed {
                let t0 = Instant::now();
                match analyze(&cfg.analysis) {
                    Ok(ds) => {
                        let Ok(json) = serde_json::to_string(&ds) else {
                            continue;
                        };
                        let tpl_override = canonical_tpl
                            .as_ref()
                            .and_then(|p| fs::read_to_string(p).ok());
                        if let Ok(html) = render_html_from_json(&json, tpl_override.as_deref()) {
                            let _ = fs::write(&cfg.output_path, &html);
                            let kind = if template_changed { "page" } else { "data" };
                            let ver = handle.update(html, json, kind);
                            println!(
                                "[watch] Re-analyzed in {:.2}s -> {} refresh (v{ver})",
                                t0.elapsed().as_secs_f64(),
                                if kind == "page" {
                                    "full page"
                                } else {
                                    "in-place"
                                }
                            );
                        }
                    }
                    Err(e) => {
                        eprintln!("[watch] Re-analysis failed: {e}");
                    }
                }
            }
        }
    });

    Ok(())
}

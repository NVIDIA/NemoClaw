// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use cargo_metrics::{
    AnalysisConfig, analyze, report,
    server::{ReportServer, ServerExit},
    watch::{SelfRebuildConfig, WatchConfig, spawn_watcher},
};
use clap::Parser;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

/// Static AST complexity, crate/module coupling, and git hotspot visualizer for Rust workspaces.
#[derive(Debug, Parser)]
#[command(name = "cargo-metrics", version, about)]
struct Cli {
    /// Path to the Cargo workspace root (defaults to current directory).
    #[arg(short = 'p', long, default_value = ".")]
    path: PathBuf,

    /// Destination path for the self-contained HTML report.
    #[arg(short = 'o', long, default_value = "target/cargo-metrics-report.html")]
    output: PathBuf,

    /// Optional path to also write the raw JSON metrics dataset.
    #[arg(long)]
    json: Option<PathBuf>,

    /// Custom title for the report (defaults to workspace directory name).
    #[arg(long)]
    title: Option<String>,

    /// Skip git history analysis (static AST and Cargo metadata only).
    #[arg(long)]
    no_git: bool,

    /// Skip commits touching more than N Rust files when computing temporal co-change.
    #[arg(long, default_value_t = 25)]
    max_cochange_files: usize,

    /// Mark an additional workspace crate as a test/fixture crate (repeatable).
    #[arg(long = "test-crate")]
    test_crates: Vec<String>,

    /// Localhost port for serving the report (0 picks an available ephemeral port).
    #[arg(long, default_value_t = 0)]
    port: u16,

    /// Write the HTML report and exit without starting the local HTTP server.
    #[arg(long)]
    no_serve: bool,

    /// Start the local HTTP server without automatically opening the browser.
    #[arg(long)]
    no_open: bool,

    /// Disable live file watching / hot reload while serving.
    #[arg(long)]
    no_watch: bool,

    /// Optional path to a live HTML template file for hot-reloading UI edits without recompiling.
    #[arg(long)]
    template: Option<PathBuf>,
}

fn open_url(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let status = Command::new("open").arg(url).status();
    #[cfg(target_os = "linux")]
    let status = Command::new("xdg-open").arg(url).status();
    #[cfg(target_os = "windows")]
    let status = Command::new("cmd").args(["/C", "start", "", url]).status();

    match status {
        Ok(s) if s.success() => Ok(()),
        Ok(s) => Err(format!("browser opener exited with {s}")),
        Err(e) => Err(format!("failed to open browser: {e}")),
    }
}

fn resolve_live_template(explicit: Option<PathBuf>, workspace_root: &Path) -> Option<PathBuf> {
    if let Some(p) = explicit {
        return Some(p);
    }
    let candidate = workspace_root.join("tools/cargo-metrics/src/template.html");
    if candidate.is_file() {
        return Some(candidate);
    }
    None
}

fn resolve_self_rebuild(workspace_root: &Path) -> Option<SelfRebuildConfig> {
    let manifest_path = workspace_root.join("tools/cargo-metrics/Cargo.toml");
    if !manifest_path.is_file() {
        return None;
    }
    let target_dir = workspace_root.join("target/cargo-metrics");
    Some(SelfRebuildConfig {
        manifest_path,
        target_dir,
    })
}

fn restart_in_place(bound_port: u16) -> ExitCode {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;

        let exe = match std::env::current_exe() {
            Ok(p) => p,
            Err(e) => {
                eprintln!("error: failed to locate current executable: {e}");
                return ExitCode::FAILURE;
            }
        };

        // Preserve original arguments while pinning the same port and suppressing duplicate browser tabs.
        let mut next_args: Vec<String> = Vec::new();
        let orig: Vec<String> = std::env::args().skip(1).collect();
        let mut i = 0;
        while i < orig.len() {
            if orig[i] == "--port" {
                i += 2;
                continue;
            }
            if orig[i].starts_with("--port=") || orig[i] == "--no-open" {
                i += 1;
                continue;
            }
            next_args.push(orig[i].clone());
            i += 1;
        }
        next_args.push("--port".to_string());
        next_args.push(bound_port.to_string());
        next_args.push("--no-open".to_string());

        let err = Command::new(&exe).args(&next_args).exec();
        eprintln!("error: failed to exec {}: {err}", exe.display());
        ExitCode::FAILURE
    }
    #[cfg(not(unix))]
    {
        let _ = bound_port;
        eprintln!("warning: automatic in-place restart is only supported on Unix");
        ExitCode::SUCCESS
    }
}

fn main() -> ExitCode {
    // Support invocation both as `cargo-metrics [ARGS]` and as a Cargo subcommand `cargo metrics [ARGS]`.
    let mut raw_args: Vec<String> = std::env::args().collect();
    if raw_args.get(1).map(|s| s.as_str()) == Some("metrics") {
        raw_args.remove(1);
    }
    let cli = Cli::parse_from(raw_args);

    let extra_test_crates: HashSet<String> = cli.test_crates.into_iter().collect();
    let cfg = AnalysisConfig {
        workspace_path: cli.path,
        title: cli.title,
        include_git: !cli.no_git,
        max_cochange_files: cli.max_cochange_files,
        extra_test_crates,
    };

    let dataset = match analyze(&cfg) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("error: {e}");
            return ExitCode::FAILURE;
        }
    };

    let dataset_json = match serde_json::to_string(&dataset) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("error: failed to serialize JSON: {e}");
            return ExitCode::FAILURE;
        }
    };

    if let Some(json_path) = &cli.json {
        if let Some(parent) = json_path.parent()
            && !parent.as_os_str().is_empty()
        {
            let _ = fs::create_dir_all(parent);
        }
        if let Err(e) = fs::write(json_path, &dataset_json) {
            eprintln!("error: failed to write {}: {e}", json_path.display());
            return ExitCode::FAILURE;
        }
    }

    let workspace_root = cfg
        .workspace_path
        .canonicalize()
        .unwrap_or_else(|_| cfg.workspace_path.clone());
    let live_template = if !cli.no_serve && !cli.no_watch {
        resolve_live_template(cli.template, &workspace_root)
    } else {
        cli.template
    };
    let tpl_override = live_template
        .as_ref()
        .and_then(|p| fs::read_to_string(p).ok());

    let html = match report::render_html_from_json(&dataset_json, tpl_override.as_deref()) {
        Ok(h) => h,
        Err(e) => {
            eprintln!("error: {e}");
            return ExitCode::FAILURE;
        }
    };

    if let Some(parent) = cli.output.parent()
        && !parent.as_os_str().is_empty()
        && let Err(e) = fs::create_dir_all(parent)
    {
        eprintln!("error: failed to create {}: {e}", parent.display());
        return ExitCode::FAILURE;
    }
    if let Err(e) = fs::write(&cli.output, &html) {
        eprintln!("error: failed to write {}: {e}", cli.output.display());
        return ExitCode::FAILURE;
    }

    println!(
        "Analyzed {} ({} crates, {} files, {} prod SLOC, {} fns, {} clones, {} pressure points)",
        dataset.meta.repo_name,
        dataset.crates.len(),
        dataset.meta.total_files,
        dataset.meta.prod_sloc,
        dataset.meta.total_functions,
        dataset.clones.len(),
        dataset.pressure_points.len(),
    );
    println!(
        "Report written to {} ({:.1} KB)",
        cli.output.display(),
        html.len() as f64 / 1024.0
    );

    if cli.no_serve {
        return ExitCode::SUCCESS;
    }

    let self_rebuild = if !cli.no_serve && !cli.no_watch {
        resolve_self_rebuild(&workspace_root)
    } else {
        None
    };

    let srv = match ReportServer::bind(cli.port, workspace_root, html, dataset_json) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("error: {e}");
            return ExitCode::FAILURE;
        }
    };
    let bound_port = srv.port();

    if !cli.no_watch {
        let watch_cfg = WatchConfig {
            analysis: cfg,
            output_path: cli.output.clone(),
            template_path: live_template.clone(),
            self_rebuild: self_rebuild.clone(),
        };
        match spawn_watcher(watch_cfg, srv.handle()) {
            Ok(()) => {
                if self_rebuild.is_some() {
                    println!(
                        "Watching workspace, template, and cargo-metrics Rust sources for hot reload"
                    );
                } else if let Some(tpl) = &live_template {
                    println!(
                        "Watching workspace + live template ({}) for hot reload",
                        tpl.display()
                    );
                } else {
                    println!("Watching workspace for hot reload");
                }
            }
            Err(e) => eprintln!("warning: file watcher disabled ({e})"),
        }
    }

    let url = srv.url();
    println!("Serving report at {url} (Press Ctrl+C to stop)");

    if !cli.no_open
        && let Err(e) = open_url(&url)
    {
        eprintln!("warning: {e}");
    }

    match srv.serve_forever() {
        Ok(ServerExit::Restart) => restart_in_place(bound_port),
        Ok(ServerExit::Stopped) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::FAILURE
        }
    }
}

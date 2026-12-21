// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use cargo_metrics::{AnalysisConfig, analyze, report, server::ReportServer};
use clap::Parser;
use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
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

    let html = match report::render_html(&dataset) {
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

    let workspace_root = cfg
        .workspace_path
        .canonicalize()
        .unwrap_or_else(|_| cfg.workspace_path.clone());
    let srv = match ReportServer::bind(cli.port, workspace_root, html, dataset_json) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("error: {e}");
            return ExitCode::FAILURE;
        }
    };

    let url = srv.url();
    println!("Serving report at {url} (Press Ctrl+C to stop)");

    if !cli.no_open
        && let Err(e) = open_url(&url)
    {
        eprintln!("warning: {e}");
    }

    if let Err(e) = srv.serve_forever() {
        eprintln!("error: {e}");
        return ExitCode::FAILURE;
    }

    ExitCode::SUCCESS
}

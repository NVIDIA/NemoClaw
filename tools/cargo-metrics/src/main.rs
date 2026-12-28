// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use cargo_metrics::{
    AnalysisConfig, analyze, cli_output, report,
    server::{ReportServer, ServerExit},
    watch::{SelfRebuildConfig, WatchConfig, spawn_watcher},
};
use clap::{Parser, Subcommand};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

/// Static AST complexity, crate/module coupling, and git hotspot CLI & dashboard for Rust workspaces.
#[derive(Debug, Parser)]
#[command(name = "cargo-metrics", version, about)]
struct Cli {
    /// Print the complete CLI & agent investigation guide and exit.
    #[arg(long, global = true)]
    skill: bool,

    /// Path to the Cargo workspace root (defaults to current directory).
    #[arg(short = 'p', long, global = true, default_value = ".")]
    path: PathBuf,

    /// Custom title for reports (defaults to workspace directory name).
    #[arg(long, global = true)]
    title: Option<String>,

    /// Skip git history analysis (static AST and Cargo metadata only).
    #[arg(long, global = true)]
    no_git: bool,

    /// Skip commits touching more than N Rust files when computing temporal co-change.
    #[arg(long, global = true, default_value_t = 25)]
    max_cochange_files: usize,

    /// Mark an additional workspace crate as a test/fixture crate (repeatable).
    #[arg(long = "test-crate", global = true)]
    test_crates: Vec<String>,

    /// Emit machine-readable JSON output for CLI query commands.
    #[arg(long, global = true)]
    json: bool,

    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Workspace summary, ranked Pressure Points, and Crate Scorecard (default).
    Overview,

    /// Start the live-reloading local HTML dashboard and open the browser.
    #[command(visible_alias = "dashboard")]
    Serve {
        /// Destination path for the self-contained HTML report.
        #[arg(short = 'o', long, default_value = "target/cargo-metrics-report.html")]
        output: PathBuf,

        /// Localhost port for serving the report (0 picks an available ephemeral port).
        #[arg(long, default_value_t = 0)]
        port: u16,

        /// Start the local HTTP server without automatically opening the browser.
        #[arg(long)]
        no_open: bool,

        /// Disable live file watching / hot reload while serving.
        #[arg(long)]
        no_watch: bool,

        /// Optional path to a live HTML template file for hot-reloading UI edits.
        #[arg(long)]
        template: Option<PathBuf>,
    },

    /// Write a self-contained static HTML (and optional JSON) report and exit.
    Report {
        /// Destination path for the self-contained HTML report.
        #[arg(short = 'o', long, default_value = "target/cargo-metrics-report.html")]
        output: PathBuf,

        /// Optional path to also write the full raw JSON dataset.
        #[arg(long)]
        json_out: Option<PathBuf>,

        /// Optional path to a custom HTML template file.
        #[arg(long)]
        template: Option<PathBuf>,
    },

    /// Top evolutionary hotspot files (complexity x git change frequency).
    Hotspots {
        /// Restrict results to a single workspace crate.
        #[arg(long = "crate")]
        crate_name: Option<String>,

        /// Minimum hotspot score (0..100).
        #[arg(long, default_value_t = 0.0)]
        min_score: f64,

        /// Maximum number of rows to display.
        #[arg(long, default_value_t = 15)]
        limit: usize,
    },

    /// Crate dependency graph, cycles, module tangles, and symbol imports.
    Arch {
        #[command(subcommand)]
        sub: Option<ArchCommand>,
    },

    /// Temporal co-change and hidden cross-crate logical coupling.
    Cochange {
        /// Only show pairs without a direct Cargo dependency edge.
        #[arg(long)]
        hidden: bool,

        /// Show file pairs instead of crate pairs.
        #[arg(long)]
        files: bool,

        /// Restrict results to pairs involving this crate.
        #[arg(long = "crate")]
        crate_name: Option<String>,

        /// Maximum number of pairs to display.
        #[arg(long, default_value_t = 15)]
        limit: usize,
    },

    /// Code Health drilldowns: complex functions, oversized files, clones, panics, allows.
    Health {
        #[command(subcommand)]
        sub: HealthCommand,
    },

    /// Detailed dossier for a single file path or workspace crate name.
    Inspect {
        /// File path (full or suffix) or workspace crate name.
        target: String,
    },
}

#[derive(Debug, Subcommand)]
enum ArchCommand {
    /// List all dev-dependency crate cycles and intra-crate module cycles.
    Cycles,
    /// Show top-level modules and internal cycles for a single crate.
    Modules {
        /// Workspace crate name.
        crate_name: String,
    },
    /// Show cross-crate production symbol import counts.
    Imports {
        /// Optional crate name to filter importer or target.
        crate_name: Option<String>,
        /// Maximum number of rows to display.
        #[arg(long, default_value_t = 20)]
        limit: usize,
    },
}

#[derive(Debug, Subcommand)]
enum HealthCommand {
    /// Most complex production functions by cognitive complexity.
    Functions {
        #[arg(long = "crate")]
        crate_name: Option<String>,
        #[arg(long, default_value_t = 0)]
        min_cognitive: usize,
        #[arg(long, default_value_t = 15)]
        limit: usize,
    },
    /// Largest and lowest-Maintainability-Index production files.
    Files {
        #[arg(long = "crate")]
        crate_name: Option<String>,
        #[arg(long, default_value_t = 15)]
        limit: usize,
    },
    /// Normalized token-based production code clone clusters.
    Clones {
        #[arg(long)]
        cross_crate: bool,
        #[arg(long = "crate")]
        crate_name: Option<String>,
        #[arg(long, default_value_t = 15)]
        limit: usize,
    },
    /// Production `.unwrap()`, `.expect()`, and `panic!` hotspots.
    Panics {
        #[arg(long = "crate")]
        crate_name: Option<String>,
        #[arg(long, default_value_t = 15)]
        limit: usize,
    },
    /// Production `#[allow]` / `#[expect]` lint suppressions.
    Allows {
        #[arg(long = "crate")]
        crate_name: Option<String>,
        #[arg(long, default_value_t = 15)]
        limit: usize,
    },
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

fn restart_in_place(bound_port: u16, rebuilt_binary: Option<&Path>) -> ExitCode {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;

        // Prefer the explicit rebuilt binary path over `current_exe()`, because on Linux
        // `/proc/self/exe` gains a ` (deleted)` suffix once `cargo build` replaces the binary.
        let exe = match rebuilt_binary {
            Some(p) if p.is_file() => p.to_path_buf(),
            _ => match std::env::current_exe() {
                Ok(p) => p,
                Err(e) => {
                    eprintln!("error: failed to locate current executable: {e}");
                    return ExitCode::FAILURE;
                }
            },
        };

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
        let _ = (bound_port, rebuilt_binary);
        eprintln!("warning: automatic in-place restart is only supported on Unix");
        ExitCode::SUCCESS
    }
}

fn main() -> ExitCode {
    let mut raw_args: Vec<String> = std::env::args().collect();
    if raw_args.get(1).map(|s| s.as_str()) == Some("metrics") {
        raw_args.remove(1);
    }
    let cli = Cli::parse_from(raw_args);

    if cli.skill {
        cli_output::print_skill();
        return ExitCode::SUCCESS;
    }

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

    let cmd = cli.command.unwrap_or(Commands::Overview);
    let result: Result<(), String> = match cmd {
        Commands::Overview => cli_output::print_overview(&dataset, cli.json),
        Commands::Hotspots {
            crate_name,
            min_score,
            limit,
        } => {
            cli_output::print_hotspots(&dataset, crate_name.as_deref(), min_score, limit, cli.json)
        }
        Commands::Arch { sub } => match sub {
            None => cli_output::print_arch_summary(&dataset, cli.json),
            Some(ArchCommand::Cycles) => cli_output::print_arch_cycles(&dataset, cli.json),
            Some(ArchCommand::Modules { crate_name }) => {
                cli_output::print_arch_modules(&dataset, &crate_name, cli.json)
            }
            Some(ArchCommand::Imports { crate_name, limit }) => {
                cli_output::print_arch_imports(&dataset, crate_name.as_deref(), limit, cli.json)
            }
        },
        Commands::Cochange {
            hidden,
            files,
            crate_name,
            limit,
        } => cli_output::print_cochange(
            &dataset,
            hidden,
            files,
            crate_name.as_deref(),
            limit,
            cli.json,
        ),
        Commands::Health { sub } => match sub {
            HealthCommand::Functions {
                crate_name,
                min_cognitive,
                limit,
            } => cli_output::print_health_functions(
                &dataset,
                crate_name.as_deref(),
                min_cognitive,
                limit,
                cli.json,
            ),
            HealthCommand::Files { crate_name, limit } => {
                cli_output::print_health_files(&dataset, crate_name.as_deref(), limit, cli.json)
            }
            HealthCommand::Clones {
                cross_crate,
                crate_name,
                limit,
            } => cli_output::print_health_clones(
                &dataset,
                cross_crate,
                crate_name.as_deref(),
                limit,
                cli.json,
            ),
            HealthCommand::Panics { crate_name, limit } => {
                cli_output::print_health_panics(&dataset, crate_name.as_deref(), limit, cli.json)
            }
            HealthCommand::Allows { crate_name, limit } => {
                cli_output::print_health_allows(&dataset, crate_name.as_deref(), limit, cli.json)
            }
        },
        Commands::Inspect { target } => cli_output::print_inspect(&dataset, &target, cli.json),
        Commands::Report {
            output,
            json_out,
            template,
        } => {
            let dataset_json = serde_json::to_string(&dataset)
                .map_err(|e| format!("failed to serialize JSON: {e}"));
            let dataset_json = match dataset_json {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("error: {e}");
                    return ExitCode::FAILURE;
                }
            };
            if let Some(jp) = json_out {
                if let Some(parent) = jp.parent()
                    && !parent.as_os_str().is_empty()
                {
                    let _ = fs::create_dir_all(parent);
                }
                if let Err(e) = fs::write(&jp, &dataset_json) {
                    eprintln!("error: failed to write {}: {e}", jp.display());
                    return ExitCode::FAILURE;
                }
            }
            let tpl_override = template.as_ref().and_then(|p| fs::read_to_string(p).ok());
            match report::render_html_from_json(&dataset_json, tpl_override.as_deref()) {
                Ok(html) => {
                    if let Some(parent) = output.parent()
                        && !parent.as_os_str().is_empty()
                        && let Err(e) = fs::create_dir_all(parent)
                    {
                        eprintln!("error: failed to create {}: {e}", parent.display());
                        return ExitCode::FAILURE;
                    }
                    if let Err(e) = fs::write(&output, &html) {
                        eprintln!("error: failed to write {}: {e}", output.display());
                        return ExitCode::FAILURE;
                    }
                    println!(
                        "Report written to {} ({:.1} KB)",
                        output.display(),
                        html.len() as f64 / 1024.0
                    );
                    Ok(())
                }
                Err(e) => Err(e),
            }
        }
        Commands::Serve {
            output,
            port,
            no_open,
            no_watch,
            template,
        } => {
            let dataset_json = match serde_json::to_string(&dataset) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("error: failed to serialize JSON: {e}");
                    return ExitCode::FAILURE;
                }
            };
            let workspace_root = cfg
                .workspace_path
                .canonicalize()
                .unwrap_or_else(|_| cfg.workspace_path.clone());
            let live_template = if !no_watch {
                resolve_live_template(template, &workspace_root)
            } else {
                template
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

            if let Some(parent) = output.parent()
                && !parent.as_os_str().is_empty()
                && let Err(e) = fs::create_dir_all(parent)
            {
                eprintln!("error: failed to create {}: {e}", parent.display());
                return ExitCode::FAILURE;
            }
            if let Err(e) = fs::write(&output, &html) {
                eprintln!("error: failed to write {}: {e}", output.display());
                return ExitCode::FAILURE;
            }

            let self_rebuild = if !no_watch {
                resolve_self_rebuild(&workspace_root)
            } else {
                None
            };

            let srv = match ReportServer::bind(port, workspace_root, html, dataset_json) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("error: {e}");
                    return ExitCode::FAILURE;
                }
            };
            let bound_port = srv.port();

            if !no_watch {
                let watch_cfg = WatchConfig {
                    analysis: cfg,
                    output_path: output.clone(),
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
            println!("Serving dashboard at {url} (Press Ctrl+C to stop)");

            if !no_open && let Err(e) = open_url(&url) {
                eprintln!("warning: {e}");
            }

            return match srv.serve_forever() {
                Ok(ServerExit::Restart) => {
                    let rebuilt = self_rebuild.as_ref().map(SelfRebuildConfig::binary_path);
                    restart_in_place(bound_port, rebuilt.as_deref())
                }
                Ok(ServerExit::Stopped) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("error: {e}");
                    ExitCode::FAILURE
                }
            };
        }
    };

    if let Err(e) = result {
        eprintln!("error: {e}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

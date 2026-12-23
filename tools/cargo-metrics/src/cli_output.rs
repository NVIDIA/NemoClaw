// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::model::Dataset;
use serde::Serialize;

const SKILL_GUIDE: &str = r#"# cargo-metrics — CLI & Agent Investigation Guide

`cargo metrics` analyzes any Rust Cargo workspace using `syn` v2 AST parsing, `cargo metadata`, and code-centric `git log` history (no delivery/process metrics).

## Commands

| Command | Purpose |
|---|---|
| `cargo metrics` / `cargo metrics overview` | Workspace summary, ranked Pressure Points, and Crate Scorecard |
| `cargo metrics serve` (alias `dashboard`) | Start live-reloading local HTML dashboard and open browser |
| `cargo metrics report -o <file>` | Write a self-contained static HTML report and exit |
| `cargo metrics hotspots [--crate C] [--min-score N] [--limit N]` | Top files by Tornhill hotspot score (complexity x git churn) |
| `cargo metrics arch` | Crate DAG coupling summary (Fan-In/Out, I, A, D, cycles) |
| `cargo metrics arch cycles` | All workspace dev-dependency cycles and intra-crate module cycles |
| `cargo metrics arch modules <crate>` | Top-level module graph and Tarjan SCC cycles inside `<crate>` |
| `cargo metrics arch imports [crate]` | Cross-crate production symbol import counts |
| `cargo metrics cochange [--hidden] [--files] [--crate C] [--limit N]` | Temporal co-change crate or file pairs (bulk commits >25 files skipped) |
| `cargo metrics health functions [--crate C] [--min-cognitive N] [--limit N]` | Most complex production functions (cognitive, cyclomatic, nesting, SLOC) |
| `cargo metrics health files [--crate C] [--limit N]` | Largest and lowest-Maintainability-Index production files |
| `cargo metrics health clones [--cross-crate] [--crate C] [--limit N]` | Normalized token code clones (>=65 tokens) |
| `cargo metrics health panics [--crate C] [--limit N]` | Production `.unwrap()` / `.expect()` / `panic!` density |
| `cargo metrics health allows [--crate C] [--limit N]` | Production `#[allow]` / `#[expect]` lint frequency and top files |
| `cargo metrics inspect <file-or-crate>` | Full dossier for one file (functions, co-change, deps) or one crate |

## Global Flags

- `--json` — Emit machine-readable JSON for any CLI query subcommand
- `--no-git` — Skip git history for fast (~0.4s) static-only checks
- `-p, --path <DIR>` — Analyze another Cargo workspace root
- `--test-crate <NAME>` — Mark an additional crate as test/fixture code (repeatable)

## Recommended Agent Investigation Workflow

1. Start broad: `cargo metrics overview --json` to identify top Pressure Points.
2. Drill into hotspots or architecture:
   - `cargo metrics hotspots --limit 10 --json`
   - `cargo metrics arch cycles --json`
   - `cargo metrics cochange --hidden --json`
3. Inspect a specific target before proposing changes:
   - `cargo metrics inspect <file_path> --json`
   - `cargo metrics health functions --crate <crate> --min-cognitive 25 --json`
4. After a refactor, re-run `cargo metrics inspect <file_path> --no-git` to verify complexity, nesting, or cycle reductions.
"#;

pub fn print_skill() {
    print!("{SKILL_GUIDE}");
}

fn print_json<T: Serialize>(value: &T) -> Result<(), String> {
    let s = serde_json::to_string_pretty(value)
        .map_err(|e| format!("failed to serialize JSON output: {e}"))?;
    println!("{s}");
    Ok(())
}

pub fn print_overview(ds: &Dataset, json: bool) -> Result<(), String> {
    if json {
        #[derive(Serialize)]
        struct OverviewJson<'a> {
            meta: &'a crate::model::RepoMeta,
            pressure_points: &'a [crate::model::PressurePoint],
            crates: &'a [crate::model::CrateSummary],
        }
        return print_json(&OverviewJson {
            meta: &ds.meta,
            pressure_points: &ds.pressure_points,
            crates: &ds.crates,
        });
    }

    let high_cog = ds
        .top_prod_functions
        .iter()
        .filter(|f| f.cognitive >= 25)
        .count();
    let max_cog = ds
        .top_prod_functions
        .first()
        .map(|f| f.cognitive)
        .unwrap_or(0);
    let mod_cycles: usize = ds.crates.iter().map(|c| c.module_cycles).sum();

    println!("=== {} — Workspace Overview ===", ds.meta.repo_name);
    println!(
        "Crates: {}  |  Files: {} ({} prod)  |  SLOC: {} prod / {} test  |  Commits: {}",
        ds.crates.len(),
        ds.meta.total_files,
        ds.meta.prod_files,
        ds.meta.prod_sloc,
        ds.meta.test_sloc,
        ds.meta.total_commits,
    );
    println!(
        "Prod Fns: {} ({} >=25 cog, max {})  |  Cycles: {} dev-dep, {} module  |  Clones: {}  |  Unsafe: {}",
        ds.meta.prod_functions,
        high_cog,
        max_cog,
        ds.crate_graph.dev_cycle_edges.len(),
        mod_cycles,
        ds.clones.len(),
        ds.meta.prod_unsafe_blocks,
    );

    if !ds.pressure_points.is_empty() {
        println!("\nPressure Points ({}):", ds.pressure_points.len());
        for pp in &ds.pressure_points {
            println!(
                "  [{:<6}] {:<18} {}",
                pp.severity.to_uppercase(),
                pp.category,
                pp.title
            );
            println!("           {}", pp.detail);
        }
    }

    let mut prod_crates: Vec<_> = ds.crates.iter().filter(|c| !c.is_test_crate).collect();
    prod_crates.sort_by_key(|c| std::cmp::Reverse(c.prod_sloc));

    println!("\nTop Production Crates (by prod SLOC):");
    println!(
        "  {:<26} {:>7} {:>6} {:>6} {:>5} {:>5} {:>5} {:>6} {:>6}",
        "CRATE", "SLOC", "MAXCOG", "AVG_MI", "IN", "OUT", "I", "HOT", "CYCLES"
    );
    for c in prod_crates.iter().take(12) {
        println!(
            "  {:<26} {:>7} {:>6} {:>6.1} {:>5} {:>5} {:>5.2} {:>6.1} {:>6}",
            c.name,
            c.prod_sloc,
            c.prod_cognitive_max,
            c.avg_mi,
            c.fan_in,
            c.fan_out,
            c.instability,
            c.max_file_hotspot,
            c.module_cycles,
        );
    }

    println!(
        "\nHint: run `cargo metrics serve` for the interactive dashboard, or `cargo metrics --skill` for the full CLI & agent guide."
    );
    Ok(())
}

pub fn print_hotspots(
    ds: &Dataset,
    crate_filter: Option<&str>,
    min_score: f64,
    limit: usize,
    json: bool,
) -> Result<(), String> {
    let mut files: Vec<_> = ds
        .files
        .iter()
        .filter(|f| !f.is_test_file && f.prod_sloc > 0 && f.hotspot_score >= min_score)
        .filter(|f| crate_filter.map(|c| f.crate_name == c).unwrap_or(true))
        .collect();
    files.sort_by(|a, b| b.hotspot_score.total_cmp(&a.hotspot_score));
    files.truncate(limit);

    if json {
        return print_json(&files);
    }

    println!(
        "{:>6} {:>7} {:>7} {:>6} {:>6} {:>6} {:>6}  PATH",
        "SCORE", "COMMITS", "CHURN", "SLOC", "COGSUM", "COGMAX", "MI"
    );
    for f in &files {
        println!(
            "{:>6.1} {:>7} {:>7} {:>6} {:>6} {:>6} {:>6.1}  {}",
            f.hotspot_score,
            f.commits,
            f.churn,
            f.prod_sloc,
            f.prod_cognitive_sum,
            f.prod_cognitive_max,
            f.maintainability_index,
            f.path
        );
    }
    Ok(())
}

pub fn print_arch_summary(ds: &Dataset, json: bool) -> Result<(), String> {
    if json {
        #[derive(Serialize)]
        struct ArchJson<'a> {
            crates: &'a [crate::model::CrateSummary],
            crate_graph: &'a crate::model::CrateGraph,
        }
        return print_json(&ArchJson {
            crates: &ds.crates,
            crate_graph: &ds.crate_graph,
        });
    }

    let mut crates: Vec<_> = ds.crates.iter().filter(|c| !c.is_test_crate).collect();
    crates.sort_by(|a, b| b.layer.cmp(&a.layer).then(b.prod_sloc.cmp(&a.prod_sloc)));

    println!(
        "{:<26} {:>5} {:>4} {:>4} {:>4} {:>5} {:>5} {:>5} {:>6}",
        "CRATE", "LAYER", "IN", "OUT", "EXT", "I", "A", "D", "MODCYC"
    );
    for c in crates {
        println!(
            "{:<26} {:>5} {:>4} {:>4} {:>4} {:>5.2} {:>5.2} {:>5.2} {:>6}",
            c.name,
            c.layer,
            c.fan_in,
            c.fan_out,
            c.fan_out_external,
            c.instability,
            c.abstractness,
            c.distance_main_seq,
            c.module_cycles,
        );
    }
    if !ds.crate_graph.dev_cycle_edges.is_empty() {
        println!(
            "\nDev-dependency cycles ({}):",
            ds.crate_graph.dev_cycle_edges.len()
        );
        for e in &ds.crate_graph.dev_cycle_edges {
            println!("  {} --dev--> {}", e.source, e.target);
        }
    }
    Ok(())
}

pub fn print_arch_cycles(ds: &Dataset, json: bool) -> Result<(), String> {
    let mod_cycles: Vec<_> = ds
        .module_graphs
        .iter()
        .filter(|(_, mg)| !mg.cycles.is_empty())
        .map(|(crate_name, mg)| (crate_name, &mg.cycles))
        .collect();

    if json {
        #[derive(Serialize)]
        struct CyclesJson<'a> {
            dev_dependency_cycles: &'a [crate::cargo_meta::CrateEdge],
            module_cycles: Vec<(&'a String, &'a Vec<Vec<String>>)>,
        }
        return print_json(&CyclesJson {
            dev_dependency_cycles: &ds.crate_graph.dev_cycle_edges,
            module_cycles: mod_cycles,
        });
    }

    println!(
        "Dev-dependency crate cycles ({}):",
        ds.crate_graph.dev_cycle_edges.len()
    );
    for e in &ds.crate_graph.dev_cycle_edges {
        println!("  {} --dev--> {}", e.source, e.target);
    }
    println!("\nIntra-crate module cycles ({} crates):", mod_cycles.len());
    for (cname, cycles) in mod_cycles {
        for cyc in cycles {
            println!("  {cname}: [{}]", cyc.join(" <-> "));
        }
    }
    Ok(())
}

pub fn print_arch_modules(ds: &Dataset, crate_name: &str, json: bool) -> Result<(), String> {
    let Some(mg) = ds.module_graphs.get(crate_name) else {
        return Err(format!("crate `{crate_name}` not found in module graphs"));
    };
    if json {
        return print_json(mg);
    }
    println!(
        "=== {} — Intra-Crate Modules ({} nodes, {} edges, {} cycles) ===",
        crate_name,
        mg.nodes.len(),
        mg.edges.len(),
        mg.cycles.len()
    );
    if !mg.cycles.is_empty() {
        println!("Cycles:");
        for cyc in &mg.cycles {
            println!("  [{}]", cyc.join(" <-> "));
        }
    }
    println!(
        "\n{:<24} {:>5} {:>7} {:>6} {:>4} {:>4} {:>6}",
        "MODULE", "FILES", "SLOC", "COGSUM", "IN", "OUT", "HOTMAX"
    );
    for n in &mg.nodes {
        println!(
            "{:<24} {:>5} {:>7} {:>6} {:>4} {:>4} {:>6.1}",
            n.id, n.files, n.prod_sloc, n.cognitive_sum, n.fan_in, n.fan_out, n.hotspot_max
        );
    }
    Ok(())
}

pub fn print_arch_imports(
    ds: &Dataset,
    crate_filter: Option<&str>,
    limit: usize,
    json: bool,
) -> Result<(), String> {
    let mut rows: Vec<_> = ds
        .symbol_matrix
        .iter()
        .filter(|s| {
            crate_filter
                .map(|c| s.source == c || s.target == c)
                .unwrap_or(true)
        })
        .collect();
    rows.sort_by_key(|s| std::cmp::Reverse(s.distinct_symbols));
    rows.truncate(limit);

    if json {
        return print_json(&rows);
    }
    println!(
        "{:<26} {:<26} {:>8} {:>6}",
        "IMPORTER", "TARGET", "SYMBOLS", "FILES"
    );
    for r in rows {
        println!(
            "{:<26} {:<26} {:>8} {:>6}",
            r.source, r.target, r.distinct_symbols, r.files_importing
        );
    }
    Ok(())
}

pub fn print_cochange(
    ds: &Dataset,
    hidden_only: bool,
    files_mode: bool,
    crate_filter: Option<&str>,
    limit: usize,
    json: bool,
) -> Result<(), String> {
    if files_mode {
        let mut pairs: Vec<_> = ds
            .cochange
            .file_pairs
            .iter()
            .filter(|p| !hidden_only || p.is_hidden)
            .filter(|p| {
                crate_filter
                    .map(|c| p.crate_a == c || p.crate_b == c)
                    .unwrap_or(true)
            })
            .collect();
        pairs.truncate(limit);
        if json {
            return print_json(&pairs);
        }
        println!(
            "{:<8} {:>6} {:>5}  FILE A  <->  FILE B",
            "TYPE", "SHARED", "STR"
        );
        for p in pairs {
            let kind = if p.is_hidden {
                "HIDDEN"
            } else if p.cross_crate {
                "CROSS"
            } else {
                "SAME"
            };
            println!(
                "{:<8} {:>6} {:>4}%  {}  <->  {}",
                kind,
                p.shared_commits,
                (p.strength * 100.0).round() as usize,
                p.file_a,
                p.file_b
            );
        }
        return Ok(());
    }

    let mut pairs: Vec<_> = ds
        .cochange
        .crate_pairs
        .iter()
        .filter(|p| !hidden_only || p.is_hidden)
        .filter(|p| {
            crate_filter
                .map(|c| p.source == c || p.target == c)
                .unwrap_or(true)
        })
        .collect();
    pairs.truncate(limit);

    if json {
        return print_json(&pairs);
    }
    println!(
        "{:<8} {:<24} {:<24} {:>6} {:>5} {:>5}",
        "TYPE", "CRATE A", "CRATE B", "SHARED", "STR", "JAC"
    );
    for p in pairs {
        println!(
            "{:<8} {:<24} {:<24} {:>6} {:>4}% {:>4}%",
            if p.is_hidden { "HIDDEN" } else { "DIRECT" },
            p.source,
            p.target,
            p.shared_commits,
            (p.strength * 100.0).round() as usize,
            (p.jaccard * 100.0).round() as usize,
        );
    }
    Ok(())
}

pub fn print_health_functions(
    ds: &Dataset,
    crate_filter: Option<&str>,
    min_cognitive: usize,
    limit: usize,
    json: bool,
) -> Result<(), String> {
    let mut fns: Vec<_> = ds
        .top_prod_functions
        .iter()
        .filter(|f| f.cognitive >= min_cognitive)
        .filter(|f| crate_filter.map(|c| f.crate_name == c).unwrap_or(true))
        .collect();
    fns.truncate(limit);

    if json {
        return print_json(&fns);
    }
    println!(
        "{:>4} {:>4} {:>4} {:>5} {:>4}  {:<36}  LOCATION",
        "COG", "CYC", "NEST", "SLOC", "PAR", "FUNCTION"
    );
    for f in fns {
        println!(
            "{:>4} {:>4} {:>4} {:>5} {:>4}  {:<36}  {}:{}-{}",
            f.cognitive,
            f.cyclomatic,
            f.max_nesting,
            f.sloc,
            f.params,
            f.qualified_name,
            f.file,
            f.line_start,
            f.line_end
        );
    }
    Ok(())
}

pub fn print_health_files(
    ds: &Dataset,
    crate_filter: Option<&str>,
    limit: usize,
    json: bool,
) -> Result<(), String> {
    let mut files: Vec<_> = ds
        .files
        .iter()
        .filter(|f| !f.is_test_file && f.prod_sloc > 0)
        .filter(|f| crate_filter.map(|c| f.crate_name == c).unwrap_or(true))
        .collect();
    files.sort_by_key(|f| std::cmp::Reverse(f.prod_sloc));
    files.truncate(limit);

    if json {
        return print_json(&files);
    }
    println!(
        "{:>6} {:>4} {:>6} {:>6} {:>5} {:>6}  PATH",
        "SLOC", "FNS", "COGSUM", "COGMAX", "MI", "HOT"
    );
    for f in files {
        println!(
            "{:>6} {:>4} {:>6} {:>6} {:>5.1} {:>6.1}  {}",
            f.prod_sloc,
            f.prod_fn_count,
            f.prod_cognitive_sum,
            f.prod_cognitive_max,
            f.maintainability_index,
            f.hotspot_score,
            f.path
        );
    }
    Ok(())
}

pub fn print_health_clones(
    ds: &Dataset,
    cross_crate_only: bool,
    crate_filter: Option<&str>,
    limit: usize,
    json: bool,
) -> Result<(), String> {
    let mut clones: Vec<_> = ds
        .clones
        .iter()
        .filter(|c| !cross_crate_only || c.cross_crate)
        .filter(|c| {
            crate_filter
                .map(|cr| c.crates.iter().any(|x| x == cr))
                .unwrap_or(true)
        })
        .collect();
    clones.truncate(limit);

    if json {
        return print_json(&clones);
    }
    for c in clones {
        println!(
            "#{} [{}] {} tokens across {} occurrences ({})",
            c.id,
            if c.cross_crate {
                "CROSS-CRATE"
            } else {
                "INTRA-CRATE"
            },
            c.token_count,
            c.occurrences.len(),
            c.crates.join(", ")
        );
        for o in &c.occurrences {
            println!("    {}:{}-{}", o.file, o.line_start, o.line_end);
        }
    }
    Ok(())
}

pub fn print_health_panics(
    ds: &Dataset,
    crate_filter: Option<&str>,
    limit: usize,
    json: bool,
) -> Result<(), String> {
    let mut files: Vec<_> = ds
        .files
        .iter()
        .filter(|f| !f.is_test_file && f.prod_panic_total > 0)
        .filter(|f| crate_filter.map(|c| f.crate_name == c).unwrap_or(true))
        .collect();
    files.sort_by_key(|f| std::cmp::Reverse(f.prod_panic_total));
    files.truncate(limit);

    if json {
        return print_json(&files);
    }
    println!(
        "{:>6} {:>6} {:>6} {:>7}  PATH",
        "UNWRAP", "EXPECT", "PANIC", "/KSLOC"
    );
    for f in files {
        println!(
            "{:>6} {:>6} {:>6} {:>7.1}  {}",
            f.prod_unwraps, f.prod_expects, f.prod_panics, f.panic_density, f.path
        );
    }
    Ok(())
}

pub fn print_health_allows(
    ds: &Dataset,
    crate_filter: Option<&str>,
    limit: usize,
    json: bool,
) -> Result<(), String> {
    if json {
        return print_json(&ds.allows_audit);
    }
    println!(
        "Top production #[allow]/#[expect] lints (allows without reason: {}):",
        ds.meta.allows_without_reason
    );
    for (lint, cnt) in ds.allows_audit.prod_lints.iter().take(limit) {
        println!("  {:>4}  {}", cnt, lint);
    }
    println!("\nTop files:");
    for f in ds
        .allows_audit
        .top_files
        .iter()
        .filter(|f| crate_filter.map(|c| f.crate_name == c).unwrap_or(true))
        .take(limit)
    {
        println!(
            "  {:>4}  {}  [{}]",
            f.prod_allows,
            f.path,
            f.lints.join(", ")
        );
    }
    Ok(())
}

pub fn print_inspect(ds: &Dataset, target: &str, json: bool) -> Result<(), String> {
    // 1. Exact or suffix file match
    if let Some(f) = ds
        .files
        .iter()
        .find(|f| f.path == target || f.path.ends_with(target))
    {
        if json {
            return print_json(f);
        }
        println!("=== File: {} ===", f.path);
        println!(
            "Crate: {}  |  Module: {}  |  Kind: {}",
            f.crate_name,
            f.module_path,
            if f.is_test_file { "test" } else { "production" }
        );
        println!(
            "SLOC: {} prod / {} total  |  Hotspot: {}  |  MI: {}  |  Commits: {} ({} lines churn)",
            f.prod_sloc, f.sloc, f.hotspot_score, f.maintainability_index, f.commits, f.churn
        );
        println!(
            "Cognitive: sum {} / max {}  |  Cyclomatic max: {}  |  Nesting max: {}  |  Prod panics: {}u/{}e/{}p",
            f.prod_cognitive_sum,
            f.prod_cognitive_max,
            f.prod_cyclomatic_max,
            f.prod_max_nesting,
            f.prod_unwraps,
            f.prod_expects,
            f.prod_panics
        );
        if !f.top_functions.is_empty() {
            println!("\nTop Production Functions:");
            for fnm in &f.top_functions {
                println!(
                    "  :{:<4} {:<34} cog={:<3} cyc={:<3} nest={:<2} sloc={}",
                    fnm.line, fnm.name, fnm.cognitive, fnm.cyclomatic, fnm.nesting, fnm.sloc
                );
            }
        }
        if !f.cochange_partners.is_empty() {
            println!("\nTemporal Co-Change Partners:");
            for p in &f.cochange_partners {
                println!(
                    "  [{}] {} ({}x, {}%)",
                    if p.hidden { "HIDDEN" } else { "DIRECT" },
                    p.file,
                    p.shared,
                    (p.strength * 100.0).round() as usize
                );
            }
        }
        return Ok(());
    }

    // 2. Crate match
    if let Some(c) = ds.crates.iter().find(|c| c.name == target) {
        let mut top_hot: Vec<_> = ds
            .files
            .iter()
            .filter(|f| f.crate_name == c.name && !f.is_test_file)
            .collect();
        top_hot.sort_by(|a, b| b.hotspot_score.total_cmp(&a.hotspot_score));
        top_hot.truncate(5);

        let top_fns: Vec<_> = ds
            .top_prod_functions
            .iter()
            .filter(|f| f.crate_name == c.name)
            .take(5)
            .collect();

        if json {
            #[derive(Serialize)]
            struct CrateInspectJson<'a> {
                crate_summary: &'a crate::model::CrateSummary,
                module_graph: Option<&'a crate::model::ModuleGraph>,
                top_hotspots: Vec<&'a crate::model::FileReport>,
                top_functions: Vec<&'a crate::ast::FunctionMetrics>,
            }
            return print_json(&CrateInspectJson {
                crate_summary: c,
                module_graph: ds.module_graphs.get(&c.name),
                top_hotspots: top_hot,
                top_functions: top_fns,
            });
        }

        println!("=== Crate: {} ===", c.name);
        println!(
            "Layer: {}  |  SLOC: {} prod / {} test  |  Avg MI: {}  |  Max Cog: {}  |  Max Hotspot: {}",
            c.layer, c.prod_sloc, c.test_sloc, c.avg_mi, c.prod_cognitive_max, c.max_file_hotspot
        );
        println!(
            "Coupling: Fan-In={} Fan-Out={} (+{} ext)  |  I={:.2} A={:.2} D={:.2}  |  Module Cycles: {}",
            c.fan_in,
            c.fan_out,
            c.fan_out_external,
            c.instability,
            c.abstractness,
            c.distance_main_seq,
            c.module_cycles
        );
        if let Some(mg) = ds.module_graphs.get(&c.name)
            && !mg.cycles.is_empty()
        {
            println!("Module Cycles:");
            for cyc in &mg.cycles {
                println!("  [{}]", cyc.join(" <-> "));
            }
        }
        if !top_hot.is_empty() {
            println!("\nTop Hotspot Files:");
            for f in top_hot {
                println!(
                    "  score={:<5.1} commits={:<3} sloc={:<4} cog={:<3}  {}",
                    f.hotspot_score, f.commits, f.prod_sloc, f.prod_cognitive_sum, f.path
                );
            }
        }
        if !top_fns.is_empty() {
            println!("\nTop Complex Functions:");
            for f in top_fns {
                println!(
                    "  cog={:<3} cyc={:<3} nest={:<2} sloc={:<3}  {} ({}:{})",
                    f.cognitive,
                    f.cyclomatic,
                    f.max_nesting,
                    f.sloc,
                    f.qualified_name,
                    f.file,
                    f.line_start
                );
            }
        }
        return Ok(());
    }

    Err(format!(
        "no file path or crate matched `{target}` — run `cargo metrics overview` to list crates"
    ))
}

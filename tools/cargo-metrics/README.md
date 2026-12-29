<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# cargo-metrics

Independent, self-contained Rust workspace analyzer and interactive HTML visualizer for code quality, architecture, and evolutionary hotspots.

## Usage

From the NemoClaw workspace root:

```bash
cargo metrics                                 # CLI overview + Pressure Points (fast, exits immediately)
cargo metrics --skill                         # full CLI & agent investigation guide
cargo metrics serve                           # live-reloading local HTML dashboard (alias: dashboard)
cargo metrics report -o target/metrics.html   # static HTML export and exit
cargo metrics hotspots --limit 10 --json      # top evolutionary hotspots
cargo metrics arch cycles                     # dev-dep crate cycles + intra-crate module cycles
cargo metrics arch modules nemoclaw-sdk       # internal module graph for one crate
cargo metrics cochange --hidden               # hidden cross-crate temporal co-change
cargo metrics health functions --min-cognitive 25
cargo metrics inspect crates/nemoclaw-sdk/src/compile.rs
```

Or run against any Cargo workspace:

```bash
cargo run --release --manifest-path tools/cargo-metrics/Cargo.toml -- --path /path/to/workspace --open
```

## What It Measures

- **Complexity & Cognitive Load**: Sonar-style cognitive complexity, McCabe cyclomatic complexity, max nesting depth, function/file SLOC, and Maintainability Index (`syn` v2 AST, production vs. test separated).
- **Architecture & Coupling**: Workspace crate DAG, dev-dependency cycles, intra-crate module graphs and Tarjan SCC cycles, Robert Martin Instability ($I$) × Abstractness ($A$) Main Sequence, and cross-crate symbol import counts.
- **Evolutionary Hotspots & Co-Change**: Git commit frequency × complexity hotspots, commit crate-spread (shotgun surgery), and expected vs. hidden temporal co-change pairs.
- **Rust Hygiene & Duplication**: Normalized token-based code clone detection, production panic/unwrap/expect density, `unsafe` count, and `#[allow]` / `#[expect]` audit.

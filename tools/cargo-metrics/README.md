<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# cargo-metrics

Independent, self-contained Rust workspace analyzer and interactive HTML visualizer for code quality, architecture, and evolutionary hotspots.

## Usage

From the NemoClaw workspace root:

```bash
cargo metrics                         # analyze, serve on localhost with live reload, and open in browser
cargo metrics --port 7878             # serve on a fixed localhost port
cargo metrics --no-open               # serve without auto-opening a browser tab
cargo metrics --no-watch              # serve without file watching / live reload
cargo metrics --no-serve              # write target/cargo-metrics-report.html and exit
cargo metrics --no-serve --json target/metrics.json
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

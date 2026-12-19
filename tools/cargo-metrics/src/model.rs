// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::ast::{AstAnalysis, CloneCluster, FunctionMetrics, is_default_test_crate};
use crate::cargo_meta::{CrateEdge, WorkspaceMeta, canonical_pair};
use crate::git_evo::{GitEvolution, SpreadCommit};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;

#[derive(Debug, Serialize)]
pub struct Dataset {
    pub meta: RepoMeta,
    pub pressure_points: Vec<PressurePoint>,
    pub crates: Vec<CrateSummary>,
    pub crate_graph: CrateGraph,
    pub symbol_matrix: Vec<SymbolCoupling>,
    pub module_graphs: BTreeMap<String, ModuleGraph>,
    pub files: Vec<FileReport>,
    pub top_prod_functions: Vec<FunctionMetrics>,
    pub top_test_functions: Vec<FunctionMetrics>,
    pub clones: Vec<CloneCluster>,
    pub cochange: CoChangeReport,
    pub allows_audit: AllowsAudit,
}

#[derive(Debug, Serialize)]
pub struct RepoMeta {
    pub repo_name: String,
    pub total_commits: usize,
    pub head_ts: i64,
    pub oldest_ts: i64,
    pub bulk_commits_skipped: usize,
    pub total_files: usize,
    pub prod_files: usize,
    pub total_sloc: usize,
    pub prod_sloc: usize,
    pub test_sloc: usize,
    pub total_functions: usize,
    pub prod_functions: usize,
    pub parse_errors: usize,
    pub prod_unsafe_blocks: usize,
    pub allows_without_reason: usize,
}

#[derive(Debug, Serialize)]
pub struct PressurePoint {
    pub severity: String,
    pub category: String,
    pub title: String,
    pub detail: String,
    pub target_tab: String,
    pub target_crate: String,
}

#[derive(Debug, Serialize)]
pub struct CrateGraph {
    pub normal_edges: Vec<CrateEdge>,
    pub dev_edges: Vec<CrateEdge>,
    pub dev_cycle_edges: Vec<CrateEdge>,
}

#[derive(Debug, Serialize)]
pub struct SymbolCoupling {
    pub source: String,
    pub target: String,
    pub distinct_symbols: usize,
    pub files_importing: usize,
}

#[derive(Debug, Serialize)]
pub struct ModuleGraph {
    pub nodes: Vec<ModuleNode>,
    pub edges: Vec<ModuleEdge>,
    pub cycles: Vec<Vec<String>>,
}

#[derive(Debug, Serialize)]
pub struct ModuleNode {
    pub id: String,
    pub files: usize,
    pub prod_sloc: usize,
    pub prod_fns: usize,
    pub cognitive_sum: usize,
    pub commits: usize,
    pub hotspot_max: f64,
    pub fan_in: usize,
    pub fan_out: usize,
}

#[derive(Debug, Serialize)]
pub struct ModuleEdge {
    pub source: String,
    pub target: String,
    pub weight: usize,
}

#[derive(Debug, Serialize)]
pub struct CrateSummary {
    pub name: String,
    pub is_test_crate: bool,
    pub layer: usize,
    pub files: usize,
    pub prod_files: usize,
    pub test_files: usize,
    pub prod_sloc: usize,
    pub test_sloc: usize,
    pub total_sloc: usize,
    pub prod_fns: usize,
    pub test_fns: usize,
    pub prod_cognitive_sum: usize,
    pub prod_cognitive_max: usize,
    pub prod_cyclomatic_max: usize,
    pub prod_max_nesting: usize,
    pub avg_mi: f64,
    pub fan_in: usize,
    pub fan_out: usize,
    pub fan_out_external: usize,
    pub instability: f64,
    pub abstractness: f64,
    pub distance_main_seq: f64,
    pub pub_traits: usize,
    pub pub_structs: usize,
    pub pub_enums: usize,
    pub pub_surface_ratio: f64,
    pub prod_unwraps: usize,
    pub prod_expects: usize,
    pub prod_panics: usize,
    pub prod_todos: usize,
    pub prod_clones_calls: usize,
    pub prod_unsafe: usize,
    pub prod_allows: usize,
    pub panic_density: f64,
    pub clone_occurrences: usize,
    pub commits: usize,
    pub churn: usize,
    pub max_file_hotspot: f64,
    pub normal_deps: Vec<String>,
    pub dev_deps: Vec<String>,
    pub unused_ws_deps: Vec<String>,
    pub module_cycles: usize,
}

#[derive(Debug, Serialize, Clone)]
pub struct TopFnSummary {
    pub name: String,
    pub line: usize,
    pub sloc: usize,
    pub cognitive: usize,
    pub cyclomatic: usize,
    pub nesting: usize,
    pub params: usize,
}

#[derive(Debug, Serialize, Clone)]
pub struct CoChangePartner {
    pub file: String,
    pub crate_name: String,
    pub shared: usize,
    pub strength: f64,
    pub hidden: bool,
}

#[derive(Debug, Serialize)]
pub struct FileReport {
    pub path: String,
    pub crate_name: String,
    pub module_path: String,
    pub top_module: String,
    pub is_test_file: bool,
    pub total_lines: usize,
    pub sloc: usize,
    pub prod_sloc: usize,
    pub test_sloc: usize,
    pub comment_lines: usize,
    pub blank_lines: usize,
    pub fn_count: usize,
    pub prod_fn_count: usize,
    pub test_fn_count: usize,
    pub prod_cognitive_sum: usize,
    pub prod_cognitive_max: usize,
    pub prod_cyclomatic_sum: usize,
    pub prod_cyclomatic_max: usize,
    pub prod_max_nesting: usize,
    pub total_cognitive_sum: usize,
    pub total_cognitive_max: usize,
    pub maintainability_index: f64,
    pub prod_unwraps: usize,
    pub prod_expects: usize,
    pub prod_panics: usize,
    pub prod_todos: usize,
    pub prod_clones: usize,
    pub prod_unsafe_blocks: usize,
    pub prod_panic_total: usize,
    pub panic_density: f64,
    pub prod_allow_count: usize,
    pub test_allow_count: usize,
    pub commits: usize,
    pub recent_commits: usize,
    pub lines_added: usize,
    pub lines_deleted: usize,
    pub churn: usize,
    pub hotspot_score: f64,
    pub external_crates: Vec<String>,
    pub top_functions: Vec<TopFnSummary>,
    pub cochange_partners: Vec<CoChangePartner>,
}

#[derive(Debug, Serialize)]
pub struct CoChangeReport {
    pub crate_pairs: Vec<CrateCoChange>,
    pub file_pairs: Vec<FileCoChange>,
    pub crate_spread_hist: BTreeMap<String, usize>,
    pub top_spread_commits: Vec<SpreadCommit>,
}

#[derive(Debug, Serialize)]
pub struct CrateCoChange {
    pub source: String,
    pub target: String,
    pub shared_commits: usize,
    pub commits_a: usize,
    pub commits_b: usize,
    pub strength: f64,
    pub jaccard: f64,
    pub has_direct_dep: bool,
    pub is_hidden: bool,
}

#[derive(Debug, Serialize)]
pub struct FileCoChange {
    pub file_a: String,
    pub file_b: String,
    pub crate_a: String,
    pub crate_b: String,
    pub shared_commits: usize,
    pub commits_a: usize,
    pub commits_b: usize,
    pub strength: f64,
    pub cross_crate: bool,
    pub has_direct_dep: bool,
    pub is_hidden: bool,
}

#[derive(Debug, Serialize)]
pub struct AllowsAudit {
    pub prod_lints: Vec<(String, usize)>,
    pub test_lints: Vec<(String, usize)>,
    pub top_files: Vec<AllowFileSummary>,
}

#[derive(Debug, Serialize)]
pub struct AllowFileSummary {
    pub path: String,
    pub crate_name: String,
    pub prod_allows: usize,
    pub test_allows: usize,
    pub lints: Vec<String>,
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

fn detect_sccs(edges: &[(String, String)]) -> Vec<Vec<String>> {
    let mut adj: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut nodes: BTreeSet<String> = BTreeSet::new();
    for (s, t) in edges {
        if s != t {
            adj.entry(s.clone()).or_default().insert(t.clone());
            nodes.insert(s.clone());
            nodes.insert(t.clone());
        }
    }

    struct Tarjan<'a> {
        adj: &'a BTreeMap<String, BTreeSet<String>>,
        index: usize,
        indices: HashMap<String, usize>,
        lowlink: HashMap<String, usize>,
        stack: Vec<String>,
        on_stack: HashSet<String>,
        sccs: Vec<Vec<String>>,
    }

    impl<'a> Tarjan<'a> {
        fn visit(&mut self, v: &str) {
            let idx = self.index;
            self.index += 1;
            self.indices.insert(v.to_string(), idx);
            self.lowlink.insert(v.to_string(), idx);
            self.stack.push(v.to_string());
            self.on_stack.insert(v.to_string());

            if let Some(neighbors) = self.adj.get(v) {
                for w in neighbors {
                    if !self.indices.contains_key(w) {
                        self.visit(w);
                        let lw = self.lowlink[w];
                        let lv = self.lowlink.get_mut(v).unwrap();
                        if lw < *lv {
                            *lv = lw;
                        }
                    } else if self.on_stack.contains(w) {
                        let iw = self.indices[w];
                        let lv = self.lowlink.get_mut(v).unwrap();
                        if iw < *lv {
                            *lv = iw;
                        }
                    }
                }
            }

            if self.lowlink[v] == self.indices[v] {
                let mut comp = Vec::new();
                while let Some(w) = self.stack.pop() {
                    self.on_stack.remove(&w);
                    let done = w == v;
                    comp.push(w);
                    if done {
                        break;
                    }
                }
                if comp.len() > 1 {
                    comp.sort();
                    self.sccs.push(comp);
                }
            }
        }
    }

    let mut t = Tarjan {
        adj: &adj,
        index: 0,
        indices: HashMap::new(),
        lowlink: HashMap::new(),
        stack: Vec::new(),
        on_stack: HashSet::new(),
        sccs: Vec::new(),
    };
    for n in &nodes {
        if !t.indices.contains_key(n) {
            t.visit(n);
        }
    }
    t.sccs
}

pub fn build_dataset(
    repo_name: String,
    ws: WorkspaceMeta,
    ast: AstAnalysis,
    git: GitEvolution,
    extra_test_crates: &HashSet<String>,
) -> Dataset {
    // Sort functions
    let mut prod_fns: Vec<FunctionMetrics> = ast
        .functions
        .iter()
        .filter(|f| !f.is_test)
        .cloned()
        .collect();
    let mut test_fns: Vec<FunctionMetrics> = ast
        .functions
        .iter()
        .filter(|f| f.is_test)
        .cloned()
        .collect();
    let fn_cmp = |a: &FunctionMetrics, b: &FunctionMetrics| {
        b.cognitive
            .cmp(&a.cognitive)
            .then(b.cyclomatic.cmp(&a.cyclomatic))
            .then(b.sloc.cmp(&a.sloc))
    };
    prod_fns.sort_by(fn_cmp);
    test_fns.sort_by(fn_cmp);

    let mut fns_by_file: HashMap<String, Vec<TopFnSummary>> = HashMap::new();
    for fnm in &prod_fns {
        let entry = fns_by_file.entry(fnm.file.clone()).or_default();
        if entry.len() < 8 {
            entry.push(TopFnSummary {
                name: fnm.qualified_name.clone(),
                line: fnm.line_start,
                sloc: fnm.sloc,
                cognitive: fnm.cognitive,
                cyclomatic: fnm.cyclomatic,
                nesting: fnm.max_nesting,
                params: fnm.params,
            });
        }
    }

    // Hotspot normalization bounds
    let max_commits = ast
        .files
        .iter()
        .map(|f| git.file_commits.get(&f.path).copied().unwrap_or(0))
        .max()
        .unwrap_or(1)
        .max(1);
    let max_comp_size = ast
        .files
        .iter()
        .filter(|f| !f.is_test_file)
        .map(|f| f.prod_cognitive_sum as f64 + f.prod_sloc as f64 * 0.15)
        .fold(1.0_f64, f64::max);

    // Build enriched FileReports
    let mut file_reports: Vec<FileReport> = Vec::with_capacity(ast.files.len());
    let mut file_idx_by_path: HashMap<String, usize> = HashMap::new();

    // Also collect cross-crate symbols & allow stats
    let mut cross_symbols: BTreeMap<(String, String), (HashSet<String>, usize)> = BTreeMap::new();
    let mut allow_prod_counts: HashMap<String, usize> = HashMap::new();
    let mut allow_test_counts: HashMap<String, usize> = HashMap::new();
    let mut allows_without_reason = 0usize;
    let mut allow_files: Vec<AllowFileSummary> = Vec::new();

    for raw in &ast.files {
        let commits = git.file_commits.get(&raw.path).copied().unwrap_or(0);
        let recent_commits = git.file_recent_commits.get(&raw.path).copied().unwrap_or(0);
        let lines_added = git.file_added.get(&raw.path).copied().unwrap_or(0);
        let lines_deleted = git.file_deleted.get(&raw.path).copied().unwrap_or(0);
        let churn = lines_added + lines_deleted;

        let c_norm = (1.0 + commits as f64).ln() / (1.0 + max_commits as f64).ln();
        let comp_val = raw.prod_cognitive_sum as f64 + raw.prod_sloc as f64 * 0.15;
        let x_norm = if comp_val > 0.0 {
            (1.0 + comp_val).ln() / (1.0 + max_comp_size).ln()
        } else {
            0.0
        };
        let hotspot_score = round1(c_norm * x_norm * 100.0);

        let prod_panic_total = raw.prod_unwraps + raw.prod_expects + raw.prod_panics;
        let panic_density = if raw.prod_sloc >= 20 {
            round1(prod_panic_total as f64 / (raw.prod_sloc as f64 / 1000.0))
        } else {
            0.0
        };

        let mut prod_allow_count = 0usize;
        let mut test_allow_count = 0usize;
        let mut prod_lint_set: BTreeSet<String> = BTreeSet::new();
        for a in &raw.allows {
            if !a.has_reason && a.kind == "allow" {
                allows_without_reason += 1;
            }
            for lint in &a.lints {
                if a.in_test {
                    test_allow_count += 1;
                    *allow_test_counts.entry(lint.clone()).or_insert(0) += 1;
                } else {
                    prod_allow_count += 1;
                    prod_lint_set.insert(lint.clone());
                    *allow_prod_counts.entry(lint.clone()).or_insert(0) += 1;
                }
            }
        }
        if prod_allow_count > 0 {
            allow_files.push(AllowFileSummary {
                path: raw.path.clone(),
                crate_name: raw.crate_name.clone(),
                prod_allows: prod_allow_count,
                test_allows: test_allow_count,
                lints: prod_lint_set.into_iter().collect(),
            });
        }

        if !raw.is_test_file {
            for (dst, syms) in &raw.workspace_imports {
                let entry = cross_symbols
                    .entry((raw.crate_name.clone(), dst.clone()))
                    .or_insert_with(|| (HashSet::new(), 0));
                entry.0.extend(syms.iter().cloned());
                entry.1 += 1;
            }
        }

        let idx = file_reports.len();
        file_idx_by_path.insert(raw.path.clone(), idx);
        file_reports.push(FileReport {
            path: raw.path.clone(),
            crate_name: raw.crate_name.clone(),
            module_path: raw.module_path.clone(),
            top_module: raw.top_module.clone(),
            is_test_file: raw.is_test_file,
            total_lines: raw.total_lines,
            sloc: raw.sloc,
            prod_sloc: raw.prod_sloc,
            test_sloc: raw.test_sloc,
            comment_lines: raw.comment_lines,
            blank_lines: raw.blank_lines,
            fn_count: raw.fn_count,
            prod_fn_count: raw.prod_fn_count,
            test_fn_count: raw.test_fn_count,
            prod_cognitive_sum: raw.prod_cognitive_sum,
            prod_cognitive_max: raw.prod_cognitive_max,
            prod_cyclomatic_sum: raw.prod_cyclomatic_sum,
            prod_cyclomatic_max: raw.prod_cyclomatic_max,
            prod_max_nesting: raw.prod_max_nesting,
            total_cognitive_sum: raw.total_cognitive_sum,
            total_cognitive_max: raw.total_cognitive_max,
            maintainability_index: raw.maintainability_index,
            prod_unwraps: raw.prod_unwraps,
            prod_expects: raw.prod_expects,
            prod_panics: raw.prod_panics,
            prod_todos: raw.prod_todos,
            prod_clones: raw.prod_clones,
            prod_unsafe_blocks: raw.prod_unsafe_blocks,
            prod_panic_total,
            panic_density,
            prod_allow_count,
            test_allow_count,
            commits,
            recent_commits,
            lines_added,
            lines_deleted,
            churn,
            hotspot_score,
            external_crates: raw.external_crates.clone(),
            top_functions: fns_by_file.remove(&raw.path).unwrap_or_default(),
            cochange_partners: Vec::new(),
        });
    }

    // Co-change pairs (crate & file)
    let mut crate_pairs: Vec<CrateCoChange> = Vec::new();
    for ((a, b), &shared) in &git.crate_pair_shared {
        if shared < 4 {
            continue;
        }
        let ca = git.crate_commits.get(a).copied().unwrap_or(1).max(1);
        let cb = git.crate_commits.get(b).copied().unwrap_or(1).max(1);
        let strength = round3(shared as f64 / ca.min(cb) as f64);
        let jaccard = round3(shared as f64 / (ca + cb - shared).max(1) as f64);
        let has_dep = ws.direct_pair_set.contains(&canonical_pair(a, b));
        crate_pairs.push(CrateCoChange {
            source: a.clone(),
            target: b.clone(),
            shared_commits: shared,
            commits_a: ca,
            commits_b: cb,
            strength,
            jaccard,
            has_direct_dep: has_dep,
            is_hidden: !has_dep,
        });
    }
    crate_pairs.sort_by(|a, b| {
        b.shared_commits
            .cmp(&a.shared_commits)
            .then_with(|| b.strength.total_cmp(&a.strength))
    });

    let mut file_pairs: Vec<FileCoChange> = Vec::new();
    for ((a, b), &shared) in &git.file_pair_shared {
        if shared < 4 {
            continue;
        }
        let (Some(&ia), Some(&ib)) = (file_idx_by_path.get(a), file_idx_by_path.get(b)) else {
            continue;
        };
        let fa = &file_reports[ia];
        let fb = &file_reports[ib];
        let ca = fa.commits.max(1);
        let cb = fb.commits.max(1);
        let strength = round3(shared as f64 / ca.min(cb) as f64);
        if strength < 0.2 {
            continue;
        }
        let cross_crate = fa.crate_name != fb.crate_name;
        let has_dep = if !cross_crate {
            true
        } else {
            ws.direct_pair_set
                .contains(&canonical_pair(&fa.crate_name, &fb.crate_name))
        };
        file_pairs.push(FileCoChange {
            file_a: a.clone(),
            file_b: b.clone(),
            crate_a: fa.crate_name.clone(),
            crate_b: fb.crate_name.clone(),
            shared_commits: shared,
            commits_a: ca,
            commits_b: cb,
            strength,
            cross_crate,
            has_direct_dep: has_dep,
            is_hidden: cross_crate && !has_dep,
        });
    }
    file_pairs.sort_by(|a, b| {
        b.is_hidden
            .cmp(&a.is_hidden)
            .then(b.shared_commits.cmp(&a.shared_commits))
            .then_with(|| b.strength.total_cmp(&a.strength))
    });

    // Attach top 6 cochange partners per file
    for p in &file_pairs {
        if let Some(&ia) = file_idx_by_path.get(&p.file_a) {
            file_reports[ia].cochange_partners.push(CoChangePartner {
                file: p.file_b.clone(),
                crate_name: p.crate_b.clone(),
                shared: p.shared_commits,
                strength: p.strength,
                hidden: p.is_hidden,
            });
        }
        if let Some(&ib) = file_idx_by_path.get(&p.file_b) {
            file_reports[ib].cochange_partners.push(CoChangePartner {
                file: p.file_a.clone(),
                crate_name: p.crate_a.clone(),
                shared: p.shared_commits,
                strength: p.strength,
                hidden: p.is_hidden,
            });
        }
    }
    for fr in &mut file_reports {
        fr.cochange_partners.sort_by(|a, b| {
            b.shared
                .cmp(&a.shared)
                .then_with(|| b.strength.total_cmp(&a.strength))
        });
        fr.cochange_partners.truncate(6);
    }

    // Intra-crate module graphs
    let mut raw_by_crate: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (idx, raw) in ast.files.iter().enumerate() {
        raw_by_crate
            .entry(raw.crate_name.clone())
            .or_default()
            .push(idx);
    }

    let mut module_graphs: BTreeMap<String, ModuleGraph> = BTreeMap::new();
    for (cname, indices) in &raw_by_crate {
        let mut mod_stats: BTreeMap<String, (usize, usize, usize, usize, usize, f64)> =
            BTreeMap::new();
        let mut edge_weights: BTreeMap<(String, String), usize> = BTreeMap::new();

        for &idx in indices {
            let raw = &ast.files[idx];
            if raw.is_test_file {
                continue;
            }
            let fr = &file_reports[idx];
            let st = mod_stats
                .entry(raw.top_module.clone())
                .or_insert((0, 0, 0, 0, 0, 0.0));
            st.0 += 1;
            st.1 += raw.prod_sloc;
            st.2 += raw.prod_fn_count;
            st.3 += raw.prod_cognitive_sum;
            st.4 += fr.commits;
            st.5 = st.5.max(fr.hotspot_score);

            for target_m in &raw.internal_module_imports {
                if target_m != &raw.top_module {
                    *edge_weights
                        .entry((raw.top_module.clone(), target_m.clone()))
                        .or_insert(0) += 1;
                }
            }
        }
        if mod_stats.is_empty() {
            continue;
        }
        let known_mods: HashSet<String> = mod_stats.keys().cloned().collect();
        let mut edges: Vec<ModuleEdge> = Vec::new();
        let mut mod_fi: HashMap<String, usize> = HashMap::new();
        let mut mod_fo: HashMap<String, usize> = HashMap::new();
        for ((s, t), w) in edge_weights {
            if known_mods.contains(&s) && known_mods.contains(&t) {
                *mod_fo.entry(s.clone()).or_insert(0) += 1;
                *mod_fi.entry(t.clone()).or_insert(0) += 1;
                edges.push(ModuleEdge {
                    source: s,
                    target: t,
                    weight: w,
                });
            }
        }
        let edge_pairs: Vec<(String, String)> = edges
            .iter()
            .map(|e| (e.source.clone(), e.target.clone()))
            .collect();
        let cycles = detect_sccs(&edge_pairs);
        let mut nodes: Vec<ModuleNode> = mod_stats
            .into_iter()
            .map(|(id, st)| ModuleNode {
                fan_in: mod_fi.get(&id).copied().unwrap_or(0),
                fan_out: mod_fo.get(&id).copied().unwrap_or(0),
                id,
                files: st.0,
                prod_sloc: st.1,
                prod_fns: st.2,
                cognitive_sum: st.3,
                commits: st.4,
                hotspot_max: round1(st.5),
            })
            .collect();
        nodes.sort_by_key(|a| std::cmp::Reverse(a.prod_sloc));
        module_graphs.insert(
            cname.clone(),
            ModuleGraph {
                nodes,
                edges,
                cycles,
            },
        );
    }

    // Fan-in / Fan-out
    let mut fan_in: HashMap<String, usize> = HashMap::new();
    let mut fan_out: HashMap<String, usize> = HashMap::new();
    for e in &ws.normal_edges {
        *fan_out.entry(e.source.clone()).or_insert(0) += 1;
        *fan_in.entry(e.target.clone()).or_insert(0) += 1;
    }

    let mut clone_occ_by_crate: HashMap<String, usize> = HashMap::new();
    for cl in &ast.clones {
        for occ in &cl.occurrences {
            *clone_occ_by_crate
                .entry(occ.crate_name.clone())
                .or_insert(0) += 1;
        }
    }

    let symbol_matrix: Vec<SymbolCoupling> = cross_symbols
        .iter()
        .map(|((src, dst), (syms, files))| SymbolCoupling {
            source: src.clone(),
            target: dst.clone(),
            distinct_symbols: syms.len(),
            files_importing: *files,
        })
        .collect();

    // Crate summaries
    let mut crate_summaries: Vec<CrateSummary> = Vec::new();
    for (cname, cm) in &ws.crates {
        let indices = raw_by_crate.get(cname).map(|v| v.as_slice()).unwrap_or(&[]);
        let mut prod_files = 0usize;
        let mut test_files = 0usize;
        let mut prod_sloc = 0usize;
        let mut test_sloc = 0usize;
        let mut total_sloc = 0usize;
        let mut prod_fn_cnt = 0usize;
        let mut test_fn_cnt = 0usize;
        let mut cog_sum = 0usize;
        let mut cog_max = 0usize;
        let mut cyc_max = 0usize;
        let mut nest_max = 0usize;
        let mut mi_weighted = 0.0f64;
        let mut pub_traits = 0usize;
        let mut pub_structs = 0usize;
        let mut pub_enums = 0usize;
        let mut pub_fns = 0usize;
        let mut pub_types = 0usize;
        let mut pub_crate = 0usize;
        let mut priv_items = 0usize;
        let mut prod_unwraps = 0usize;
        let mut prod_expects = 0usize;
        let mut prod_panics = 0usize;
        let mut prod_todos = 0usize;
        let mut prod_clones_calls = 0usize;
        let mut prod_unsafe = 0usize;
        let mut prod_allows = 0usize;
        let mut max_file_hotspot = 0.0f64;

        for &idx in indices {
            let raw = &ast.files[idx];
            let fr = &file_reports[idx];
            if raw.is_test_file {
                test_files += 1;
            } else {
                prod_files += 1;
                mi_weighted += raw.maintainability_index * raw.prod_sloc as f64;
                max_file_hotspot = max_file_hotspot.max(fr.hotspot_score);
            }
            prod_sloc += raw.prod_sloc;
            test_sloc += raw.test_sloc;
            total_sloc += raw.sloc;
            prod_fn_cnt += raw.prod_fn_count;
            test_fn_cnt += raw.test_fn_count;
            cog_sum += raw.prod_cognitive_sum;
            cog_max = cog_max.max(raw.prod_cognitive_max);
            cyc_max = cyc_max.max(raw.prod_cyclomatic_max);
            nest_max = nest_max.max(raw.prod_max_nesting);
            pub_traits += raw.pub_traits;
            pub_structs += raw.pub_structs;
            pub_enums += raw.pub_enums;
            pub_fns += raw.pub_fns;
            pub_types += raw.pub_types;
            pub_crate += raw.pub_crate_items;
            priv_items += raw.private_items;
            prod_unwraps += raw.prod_unwraps;
            prod_expects += raw.prod_expects;
            prod_panics += raw.prod_panics;
            prod_todos += raw.prod_todos;
            prod_clones_calls += raw.prod_clones;
            prod_unsafe += raw.prod_unsafe_blocks;
            prod_allows += fr.prod_allow_count;
        }

        let avg_mi = if prod_sloc > 0 {
            round1(mi_weighted / prod_sloc as f64)
        } else if !indices.is_empty() {
            round1(
                indices
                    .iter()
                    .map(|&i| ast.files[i].maintainability_index)
                    .sum::<f64>()
                    / indices.len() as f64,
            )
        } else {
            100.0
        };

        let ca = fan_in.get(cname).copied().unwrap_or(0);
        let ce = fan_out.get(cname).copied().unwrap_or(0);
        let instability = if ca + ce > 0 {
            round3(ce as f64 / (ca + ce) as f64)
        } else {
            0.0
        };
        let denom_abs = pub_traits + pub_structs + pub_enums;
        let abstractness = if denom_abs > 0 {
            round3(pub_traits as f64 / denom_abs as f64)
        } else {
            0.0
        };
        let distance_main_seq = round3((abstractness + instability - 1.0).abs());
        let pub_total = pub_traits + pub_structs + pub_enums + pub_fns + pub_types;
        let all_items = pub_total + pub_crate + priv_items;
        let pub_surface_ratio = if all_items > 0 {
            round3(pub_total as f64 / all_items as f64)
        } else {
            0.0
        };
        let panic_density = if prod_sloc >= 50 {
            round1((prod_unwraps + prod_expects + prod_panics) as f64 / (prod_sloc as f64 / 1000.0))
        } else {
            0.0
        };

        let is_test_crate = is_default_test_crate(cname, extra_test_crates);
        let unused_ws_deps = if is_test_crate {
            Vec::new()
        } else {
            cm.normal_deps
                .iter()
                .filter(|d| !cross_symbols.contains_key(&(cname.clone(), (*d).clone())))
                .cloned()
                .collect()
        };

        crate_summaries.push(CrateSummary {
            name: cname.clone(),
            is_test_crate,
            layer: cm.layer,
            files: indices.len(),
            prod_files,
            test_files,
            prod_sloc,
            test_sloc,
            total_sloc,
            prod_fns: prod_fn_cnt,
            test_fns: test_fn_cnt,
            prod_cognitive_sum: cog_sum,
            prod_cognitive_max: cog_max,
            prod_cyclomatic_max: cyc_max,
            prod_max_nesting: nest_max,
            avg_mi,
            fan_in: ca,
            fan_out: ce,
            fan_out_external: cm.external_deps.len(),
            instability,
            abstractness,
            distance_main_seq,
            pub_traits,
            pub_structs,
            pub_enums,
            pub_surface_ratio,
            prod_unwraps,
            prod_expects,
            prod_panics,
            prod_todos,
            prod_clones_calls,
            prod_unsafe,
            prod_allows,
            panic_density,
            clone_occurrences: clone_occ_by_crate.get(cname).copied().unwrap_or(0),
            commits: git.crate_commits.get(cname).copied().unwrap_or(0),
            churn: git.crate_churn.get(cname).copied().unwrap_or(0),
            max_file_hotspot: round1(max_file_hotspot),
            normal_deps: cm.normal_deps.clone(),
            dev_deps: cm.dev_deps.clone(),
            unused_ws_deps,
            module_cycles: module_graphs
                .get(cname)
                .map(|m| m.cycles.len())
                .unwrap_or(0),
        });
    }

    // Auto-detect Design Pressure Points
    let mut pressure_points = Vec::new();
    let total_prod_sloc: usize = crate_summaries
        .iter()
        .filter(|c| !c.is_test_crate)
        .map(|c| c.prod_sloc)
        .sum();

    if let Some(hub) = crate_summaries
        .iter()
        .filter(|c| !c.is_test_crate)
        .max_by(|a, b| {
            let sa = (a.fan_in * a.fan_out) as f64 + a.prod_sloc as f64 / 5000.0;
            let sb = (b.fan_in * b.fan_out) as f64 + b.prod_sloc as f64 / 5000.0;
            sa.total_cmp(&sb)
        })
        && total_prod_sloc > 0
        && crate_summaries.len() > 1
    {
        let pct = round1(hub.prod_sloc as f64 / total_prod_sloc as f64 * 100.0);
        pressure_points.push(PressurePoint {
            severity: "high".to_string(),
            category: "Architecture Hub".to_string(),
            title: format!("{} is a central gravity well ({pct}% of prod SLOC)", hub.name),
            detail: format!(
                "Fan-in={}, Fan-out={}, Instability I={:.2}, Abstractness A={:.2} (D={:.2}). High bidirectional coupling amplifies blast radius.",
                hub.fan_in, hub.fan_out, hub.instability, hub.abstractness, hub.distance_main_seq
            ),
            target_tab: "arch".to_string(),
            target_crate: hub.name.clone(),
        });
    }

    if !ws.dev_cycle_edges.is_empty() {
        let cyc_strs: Vec<String> = ws
            .dev_cycle_edges
            .iter()
            .map(|e| format!("{} -> {}", e.source, e.target))
            .collect();
        pressure_points.push(PressurePoint {
            severity: "medium".to_string(),
            category: "Dependency Cycles".to_string(),
            title: format!(
                "{} dev-dependency cycle(s) across workspace crates",
                ws.dev_cycle_edges.len()
            ),
            detail: format!(
                "Cycles via dev-dependencies: {}. These couple crate test suites back into downstream consumers.",
                cyc_strs.join(", ")
            ),
            target_tab: "arch".to_string(),
            target_crate: ws.dev_cycle_edges[0].source.clone(),
        });
    }

    if let Some(f0) = file_reports
        .iter()
        .filter(|f| !f.is_test_file && f.hotspot_score > 0.0)
        .max_by(|a, b| a.hotspot_score.total_cmp(&b.hotspot_score))
    {
        let fname = Path::new(&f0.path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&f0.path);
        pressure_points.push(PressurePoint {
            severity: "high".to_string(),
            category: "Evolutionary Hotspot".to_string(),
            title: format!("Top hotspot: {fname} in {}", f0.crate_name),
            detail: format!(
                "Score {}/100 — touched in {} commits ({} lines churned) with {} prod SLOC and {} total cognitive complexity (max fn {}).",
                f0.hotspot_score, f0.commits, f0.churn, f0.prod_sloc, f0.prod_cognitive_sum, f0.prod_cognitive_max
            ),
            target_tab: "hotspots".to_string(),
            target_crate: f0.crate_name.clone(),
        });
    }

    let hidden_crate_pairs: Vec<&CrateCoChange> = crate_pairs
        .iter()
        .filter(|p| p.is_hidden && p.strength >= 0.25)
        .collect();
    if let Some(hc) = hidden_crate_pairs.first() {
        pressure_points.push(PressurePoint {
            severity: "high".to_string(),
            category: "Hidden Logical Coupling".to_string(),
            title: format!(
                "{} <-> {} co-change without a direct dependency",
                hc.source, hc.target
            ),
            detail: format!(
                "Changed together in {} non-bulk commits (coupling strength {}%) despite having no direct Cargo dependency edge. {} hidden crate pair(s) detected.",
                hc.shared_commits,
                (hc.strength * 100.0).round() as usize,
                hidden_crate_pairs.len()
            ),
            target_tab: "cochange".to_string(),
            target_crate: hc.source.clone(),
        });
    }

    if let Some(fn0) = prod_fns.first() {
        let high_cog_count = prod_fns.iter().filter(|f| f.cognitive >= 25).count();
        if high_cog_count > 0 {
            pressure_points.push(PressurePoint {
                severity: if fn0.cognitive >= 40 {
                    "high"
                } else {
                    "medium"
                }
                .to_string(),
                category: "Cognitive Complexity".to_string(),
                title: format!(
                    "{high_cog_count} prod function(s) exceed cognitive complexity 25 (max {})",
                    fn0.cognitive
                ),
                detail: format!(
                    "Highest: `{}` in {}:{} (cognitive={}, cyclomatic={}, nesting={}, {} SLOC).",
                    fn0.qualified_name,
                    fn0.file,
                    fn0.line_start,
                    fn0.cognitive,
                    fn0.cyclomatic,
                    fn0.max_nesting,
                    fn0.sloc
                ),
                target_tab: "smells".to_string(),
                target_crate: fn0.crate_name.clone(),
            });
        }
    }

    let cross_clones: Vec<&CloneCluster> = ast.clones.iter().filter(|c| c.cross_crate).collect();
    if !cross_clones.is_empty() {
        pressure_points.push(PressurePoint {
            severity: "medium".to_string(),
            category: "Code Duplication".to_string(),
            title: format!(
                "{} cross-crate clone cluster(s) ({} total)",
                cross_clones.len(),
                ast.clones.len()
            ),
            detail: format!(
                "Largest cross-crate clone: {} tokens across {}.",
                cross_clones[0].token_count,
                cross_clones[0].crates.join(", ")
            ),
            target_tab: "smells".to_string(),
            target_crate: cross_clones[0].crates[0].clone(),
        });
    }

    let mut crates_with_mod_cycles: Vec<(String, usize)> = module_graphs
        .iter()
        .filter(|(_, mg)| !mg.cycles.is_empty())
        .map(|(cn, mg)| (cn.clone(), mg.cycles.len()))
        .collect();
    if !crates_with_mod_cycles.is_empty() {
        crates_with_mod_cycles.sort_by_key(|a| std::cmp::Reverse(a.1));
        let top_mc: Vec<String> = crates_with_mod_cycles
            .iter()
            .take(4)
            .map(|(cn, n)| format!("{cn} ({n})"))
            .collect();
        pressure_points.push(PressurePoint {
            severity: "medium".to_string(),
            category: "Intra-Crate Tangles".to_string(),
            title: format!(
                "Internal module cycles found in {} crate(s)",
                crates_with_mod_cycles.len()
            ),
            detail: format!(
                "Strongly connected module cycles in: {}. Inspect via the Intra-Crate Module Graph.",
                top_mc.join(", ")
            ),
            target_tab: "arch".to_string(),
            target_crate: crates_with_mod_cycles[0].0.clone(),
        });
    }

    // Allows audit sorting
    let mut prod_lints: Vec<(String, usize)> = allow_prod_counts.into_iter().collect();
    prod_lints.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    prod_lints.truncate(25);
    let mut test_lints: Vec<(String, usize)> = allow_test_counts.into_iter().collect();
    test_lints.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    test_lints.truncate(15);
    allow_files.sort_by_key(|a| std::cmp::Reverse(a.prod_allows));
    allow_files.truncate(40);

    let prod_file_count = file_reports.iter().filter(|f| !f.is_test_file).count();
    let total_sloc: usize = file_reports.iter().map(|f| f.sloc).sum();
    let prod_sloc_all: usize = file_reports.iter().map(|f| f.prod_sloc).sum();
    let test_sloc_all: usize = file_reports.iter().map(|f| f.test_sloc).sum();
    let prod_unsafe_blocks: usize = file_reports.iter().map(|f| f.prod_unsafe_blocks).sum();
    let total_functions = ast.functions.len();
    let prod_functions_count = prod_fns.len();

    prod_fns.truncate(250);
    test_fns.truncate(60);
    file_pairs.truncate(250);

    Dataset {
        meta: RepoMeta {
            repo_name,
            total_commits: git.total_commits,
            head_ts: git.head_ts,
            oldest_ts: git.oldest_ts,
            bulk_commits_skipped: git.bulk_commits_skipped,
            total_files: file_reports.len(),
            prod_files: prod_file_count,
            total_sloc,
            prod_sloc: prod_sloc_all,
            test_sloc: test_sloc_all,
            total_functions,
            prod_functions: prod_functions_count,
            parse_errors: ast.parse_errors.len(),
            prod_unsafe_blocks,
            allows_without_reason,
        },
        pressure_points,
        crates: crate_summaries,
        crate_graph: CrateGraph {
            normal_edges: ws.normal_edges,
            dev_edges: ws.dev_edges,
            dev_cycle_edges: ws.dev_cycle_edges,
        },
        symbol_matrix,
        module_graphs,
        files: file_reports,
        top_prod_functions: prod_fns,
        top_test_functions: test_fns,
        clones: ast.clones,
        cochange: CoChangeReport {
            crate_pairs,
            file_pairs,
            crate_spread_hist: git.crate_spread_hist,
            top_spread_commits: git.top_spread_commits,
        },
        allows_audit: AllowsAudit {
            prod_lints,
            test_lints,
            top_files: allow_files,
        },
    }
}

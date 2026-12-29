// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

use crate::cargo_meta::WorkspaceMeta;
use proc_macro2::{TokenStream, TokenTree};
use rayon::prelude::*;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use syn::spanned::Spanned;
use syn::visit::{self, Visit};
use syn::{
    Attribute, BinOp, Expr, ExprBinary, ExprBreak, ExprCall, ExprClosure, ExprContinue,
    ExprForLoop, ExprIf, ExprLoop, ExprMacro, ExprMatch, ExprMethodCall, ExprTry, ExprUnsafe,
    ExprWhile, ImplItemFn, ItemConst, ItemEnum, ItemFn, ItemImpl, ItemMod, ItemStruct, ItemTrait,
    ItemType, ItemUse, Pat, UseTree, Visibility,
};
use walkdir::WalkDir;

#[derive(Debug)]
pub struct AstAnalysis {
    pub files: Vec<RawFileMetrics>,
    pub functions: Vec<FunctionMetrics>,
    pub clones: Vec<CloneCluster>,
    pub parse_errors: Vec<ParseError>,
}

#[derive(Debug, Serialize)]
pub struct ParseError {
    pub path: String,
    pub error: String,
}

#[derive(Debug, Clone)]
pub struct RawFileMetrics {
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
    pub pub_traits: usize,
    pub pub_structs: usize,
    pub pub_enums: usize,
    pub pub_fns: usize,
    pub pub_types: usize,
    pub pub_crate_items: usize,
    pub private_items: usize,
    pub prod_unwraps: usize,
    pub prod_expects: usize,
    pub prod_panics: usize,
    pub prod_todos: usize,
    pub prod_clones: usize,
    pub prod_unsafe_blocks: usize,
    pub test_unwraps: usize,
    pub test_expects: usize,
    pub allows: Vec<AllowAttr>,
    pub internal_module_imports: Vec<String>,
    pub workspace_imports: BTreeMap<String, Vec<String>>,
    pub external_crates: Vec<String>,
}

#[derive(Debug, Serialize, Clone)]
pub struct AllowAttr {
    pub kind: String,
    pub lints: Vec<String>,
    pub has_reason: bool,
    pub line: usize,
    pub in_test: bool,
}

#[derive(Debug, Serialize, Clone)]
pub struct FunctionMetrics {
    pub file: String,
    pub crate_name: String,
    pub top_module: String,
    pub name: String,
    pub qualified_name: String,
    pub line_start: usize,
    pub line_end: usize,
    pub sloc: usize,
    pub params: usize,
    pub cognitive: usize,
    pub cyclomatic: usize,
    pub max_nesting: usize,
    pub try_ops: usize,
    pub is_async: bool,
    pub is_pub: bool,
    pub is_test: bool,
}

#[derive(Debug, Serialize, Clone)]
pub struct CloneCluster {
    pub id: usize,
    pub token_count: usize,
    pub cross_crate: bool,
    pub crates: Vec<String>,
    pub occurrences: Vec<CloneOccurrence>,
    pub snippet: String,
}

#[derive(Debug, Serialize, Clone)]
pub struct CloneOccurrence {
    pub file: String,
    pub crate_name: String,
    pub line_start: usize,
    pub line_end: usize,
}

struct TokenChunk {
    file: String,
    crate_name: String,
    tokens: Vec<(String, usize)>,
}

pub fn is_default_test_crate(name: &str, extra_test_crates: &HashSet<String>) -> bool {
    if extra_test_crates.contains(name) {
        return true;
    }
    name == "test-support"
        || name.ends_with("-e2e")
        || name.ends_with("-test-fixtures")
        || name.ends_with("-fixture-provider")
        || name.ends_with("-test-support")
        || name.ends_with("-tests")
}

fn meta_to_simple_string(meta: &syn::Meta) -> String {
    match meta {
        syn::Meta::Path(p) => p
            .segments
            .iter()
            .map(|s| s.ident.to_string())
            .collect::<Vec<_>>()
            .join("::"),
        syn::Meta::List(l) => l.tokens.to_string(),
        syn::Meta::NameValue(nv) => format!("{:?}", nv.path),
    }
}

fn has_test_attr(attrs: &[Attribute]) -> bool {
    for attr in attrs {
        let path = attr.path();
        if path.is_ident("test") {
            return true;
        }
        if let Some(last) = path.segments.last()
            && (last.ident == "test" || last.ident == "rstest")
        {
            return true;
        }
        if path.is_ident("cfg") && meta_to_simple_string(&attr.meta).contains("test") {
            return true;
        }
    }
    false
}

fn extract_allow_attrs(attrs: &[Attribute], in_test: bool) -> Vec<AllowAttr> {
    let mut out = Vec::new();
    for attr in attrs {
        let kind = if attr.path().is_ident("allow") {
            "allow"
        } else if attr.path().is_ident("expect") {
            "expect"
        } else {
            continue;
        };
        let line = attr.pound_token.span.start().line;
        let mut lints = Vec::new();
        let mut has_reason = false;
        if let syn::Meta::List(list) = &attr.meta {
            let raw = list.tokens.to_string();
            for part in raw.split(',') {
                let p = part.trim();
                if p.is_empty() {
                    continue;
                }
                if p.starts_with("reason") {
                    has_reason = true;
                } else {
                    lints.push(p.replace(' ', ""));
                }
            }
        }
        if !lints.is_empty() {
            out.push(AllowAttr {
                kind: kind.to_string(),
                lints,
                has_reason,
                line,
                in_test,
            });
        }
    }
    out
}

fn classify_vis(vis: &Visibility) -> &'static str {
    match vis {
        Visibility::Public(_) => "pub",
        Visibility::Restricted(_) => "pub_crate",
        Visibility::Inherited => "private",
    }
}

fn flatten_use_tree(tree: &UseTree, prefix: &mut Vec<String>, out: &mut Vec<String>) {
    match tree {
        UseTree::Path(p) => {
            prefix.push(p.ident.to_string());
            flatten_use_tree(&p.tree, prefix, out);
            prefix.pop();
        }
        UseTree::Name(n) => {
            prefix.push(n.ident.to_string());
            out.push(prefix.join("::"));
            prefix.pop();
        }
        UseTree::Rename(r) => {
            prefix.push(r.ident.to_string());
            out.push(prefix.join("::"));
            prefix.pop();
        }
        UseTree::Glob(_) => {
            prefix.push("*".to_string());
            out.push(prefix.join("::"));
            prefix.pop();
        }
        UseTree::Group(g) => {
            for item in &g.items {
                flatten_use_tree(item, prefix, out);
            }
        }
    }
}

struct FnComplexityVisitor<'a> {
    fn_name: &'a str,
    nesting: usize,
    max_nesting: usize,
    cognitive: usize,
    cyclomatic: usize,
    try_ops: usize,
    last_bool_op: Option<bool>,
}

impl<'a> FnComplexityVisitor<'a> {
    fn new(fn_name: &'a str) -> Self {
        Self {
            fn_name,
            nesting: 0,
            max_nesting: 0,
            cognitive: 0,
            cyclomatic: 1,
            try_ops: 0,
            last_bool_op: None,
        }
    }

    fn visit_if_chain(&mut self, expr_if: &'a ExprIf, is_else_if: bool) {
        self.cyclomatic += 1;
        if is_else_if {
            self.cognitive += 1;
        } else {
            self.cognitive += 1 + self.nesting;
        }
        let prev_bool = self.last_bool_op.take();
        self.visit_expr(&expr_if.cond);
        self.last_bool_op = prev_bool;

        self.nesting += 1;
        self.max_nesting = self.max_nesting.max(self.nesting);
        self.visit_block(&expr_if.then_branch);
        self.nesting -= 1;

        if let Some((_, else_expr)) = &expr_if.else_branch {
            match else_expr.as_ref() {
                Expr::If(nested_if) => self.visit_if_chain(nested_if, true),
                other => {
                    self.cognitive += 1;
                    self.nesting += 1;
                    self.max_nesting = self.max_nesting.max(self.nesting);
                    self.visit_expr(other);
                    self.nesting -= 1;
                }
            }
        }
    }
}

impl<'ast> Visit<'ast> for FnComplexityVisitor<'ast> {
    fn visit_expr_if(&mut self, node: &'ast ExprIf) {
        self.visit_if_chain(node, false);
    }

    fn visit_expr_match(&mut self, node: &'ast ExprMatch) {
        self.cognitive += 1 + self.nesting;
        let prev_bool = self.last_bool_op.take();
        self.visit_expr(&node.expr);
        self.last_bool_op = prev_bool;

        self.nesting += 1;
        self.max_nesting = self.max_nesting.max(self.nesting);
        let arm_count = node.arms.len();
        for (idx, arm) in node.arms.iter().enumerate() {
            let is_catchall_last =
                idx + 1 == arm_count && arm.guard.is_none() && matches!(arm.pat, Pat::Wild(_));
            if !is_catchall_last {
                self.cyclomatic += 1;
            }
            if let Some((_, guard)) = &arm.guard {
                self.cyclomatic += 1;
                self.cognitive += 1;
                let prev = self.last_bool_op.take();
                self.visit_expr(guard);
                self.last_bool_op = prev;
            }
            self.visit_expr(&arm.body);
        }
        self.nesting -= 1;
    }

    fn visit_expr_for_loop(&mut self, node: &'ast ExprForLoop) {
        self.cyclomatic += 1;
        self.cognitive += 1 + self.nesting;
        self.visit_expr(&node.expr);
        self.nesting += 1;
        self.max_nesting = self.max_nesting.max(self.nesting);
        self.visit_block(&node.body);
        self.nesting -= 1;
    }

    fn visit_expr_while(&mut self, node: &'ast ExprWhile) {
        self.cyclomatic += 1;
        self.cognitive += 1 + self.nesting;
        let prev_bool = self.last_bool_op.take();
        self.visit_expr(&node.cond);
        self.last_bool_op = prev_bool;
        self.nesting += 1;
        self.max_nesting = self.max_nesting.max(self.nesting);
        self.visit_block(&node.body);
        self.nesting -= 1;
    }

    fn visit_expr_loop(&mut self, node: &'ast ExprLoop) {
        self.cyclomatic += 1;
        self.cognitive += 1 + self.nesting;
        self.nesting += 1;
        self.max_nesting = self.max_nesting.max(self.nesting);
        self.visit_block(&node.body);
        self.nesting -= 1;
    }

    fn visit_expr_closure(&mut self, node: &'ast ExprClosure) {
        self.nesting += 1;
        self.max_nesting = self.max_nesting.max(self.nesting);
        self.visit_expr(&node.body);
        self.nesting -= 1;
    }

    fn visit_expr_binary(&mut self, node: &'ast ExprBinary) {
        match node.op {
            BinOp::And(_) => {
                self.cyclomatic += 1;
                if self.last_bool_op != Some(true) {
                    self.cognitive += 1;
                    self.last_bool_op = Some(true);
                }
                self.visit_expr(&node.left);
                self.last_bool_op = Some(true);
                self.visit_expr(&node.right);
            }
            BinOp::Or(_) => {
                self.cyclomatic += 1;
                if self.last_bool_op != Some(false) {
                    self.cognitive += 1;
                    self.last_bool_op = Some(false);
                }
                self.visit_expr(&node.left);
                self.last_bool_op = Some(false);
                self.visit_expr(&node.right);
            }
            _ => {
                let prev = self.last_bool_op.take();
                self.visit_expr(&node.left);
                self.last_bool_op = None;
                self.visit_expr(&node.right);
                self.last_bool_op = prev;
            }
        }
    }

    fn visit_expr_break(&mut self, node: &'ast ExprBreak) {
        if node.label.is_some() {
            self.cognitive += 1;
        }
        visit::visit_expr_break(self, node);
    }

    fn visit_expr_continue(&mut self, node: &'ast ExprContinue) {
        if node.label.is_some() {
            self.cognitive += 1;
        }
        visit::visit_expr_continue(self, node);
    }

    fn visit_expr_try(&mut self, node: &'ast ExprTry) {
        self.try_ops += 1;
        visit::visit_expr_try(self, node);
    }

    fn visit_expr_call(&mut self, node: &'ast ExprCall) {
        if let Expr::Path(ep) = node.func.as_ref()
            && let Some(last) = ep.path.segments.last()
            && last.ident == self.fn_name
        {
            self.cognitive += 1;
        }
        visit::visit_expr_call(self, node);
    }
}

struct FileAstVisitor<'a> {
    file_rel: &'a str,
    crate_name: &'a str,
    top_module: &'a str,
    is_test_file: bool,
    workspace_crate_idents: &'a HashMap<String, String>,
    in_test: bool,
    impl_context: Option<String>,
    source_lines: &'a [&'a str],

    functions: Vec<FunctionMetrics>,
    test_line_ranges: Vec<(usize, usize)>,
    pub_traits: usize,
    pub_structs: usize,
    pub_enums: usize,
    pub_fns: usize,
    pub_types: usize,
    pub_crate_items: usize,
    private_items: usize,

    prod_unwraps: usize,
    prod_expects: usize,
    prod_panics: usize,
    prod_todos: usize,
    prod_clones: usize,
    prod_unsafe_blocks: usize,
    test_unwraps: usize,
    test_expects: usize,
    allows: Vec<AllowAttr>,

    internal_module_imports: BTreeSet<String>,
    workspace_imports: BTreeMap<String, BTreeSet<String>>,
    external_crates: BTreeSet<String>,
}

impl<'a> FileAstVisitor<'a> {
    fn count_sloc_in_range(&self, start: usize, end: usize) -> usize {
        if start == 0 || end < start {
            return 0;
        }
        let s = start.saturating_sub(1);
        let e = end.min(self.source_lines.len());
        self.source_lines[s..e]
            .iter()
            .filter(|l| {
                let t = l.trim();
                !t.is_empty() && !t.starts_with("//")
            })
            .count()
    }

    fn record_vis(&mut self, vis: &Visibility, kind: &str) {
        if self.in_test {
            return;
        }
        match classify_vis(vis) {
            "pub" => match kind {
                "trait" => self.pub_traits += 1,
                "struct" => self.pub_structs += 1,
                "enum" => self.pub_enums += 1,
                "fn" => self.pub_fns += 1,
                "type" => self.pub_types += 1,
                _ => {}
            },
            "pub_crate" => self.pub_crate_items += 1,
            _ => self.private_items += 1,
        }
    }

    fn record_use_path(&mut self, full_path: &str) {
        if self.in_test {
            return;
        }
        let parts: Vec<&str> = full_path.split("::").collect();
        if parts.is_empty() {
            return;
        }
        let first = parts[0];
        if first == "crate" {
            if parts.len() >= 2 && parts[1] != "*" {
                let target = parts[1].to_string();
                if target != self.top_module {
                    self.internal_module_imports.insert(target);
                }
            }
        } else if first == "super" || first == "self" {
            // intra-module relative import
        } else if let Some(ws_crate) = self.workspace_crate_idents.get(first) {
            if ws_crate != self.crate_name {
                self.workspace_imports
                    .entry(ws_crate.clone())
                    .or_default()
                    .insert(full_path.to_string());
            }
        } else if !matches!(first, "std" | "core" | "alloc" | "proc_macro") {
            self.external_crates.insert(first.to_string());
        }
    }
}

impl<'ast> Visit<'ast> for FileAstVisitor<'ast> {
    fn visit_item_mod(&mut self, node: &'ast ItemMod) {
        let prev = self.in_test;
        let is_test = prev || has_test_attr(&node.attrs);
        self.allows
            .extend(extract_allow_attrs(&node.attrs, is_test));
        if is_test && !prev {
            let sp = node.span();
            self.test_line_ranges.push((sp.start().line, sp.end().line));
        }
        self.in_test = is_test;
        visit::visit_item_mod(self, node);
        self.in_test = prev;
    }

    fn visit_item_use(&mut self, node: &'ast ItemUse) {
        let mut prefix = Vec::new();
        let mut paths = Vec::new();
        flatten_use_tree(&node.tree, &mut prefix, &mut paths);
        for p in paths {
            self.record_use_path(&p);
        }
        visit::visit_item_use(self, node);
    }

    fn visit_item_trait(&mut self, node: &'ast ItemTrait) {
        self.allows
            .extend(extract_allow_attrs(&node.attrs, self.in_test));
        self.record_vis(&node.vis, "trait");
        visit::visit_item_trait(self, node);
    }

    fn visit_item_struct(&mut self, node: &'ast ItemStruct) {
        self.allows
            .extend(extract_allow_attrs(&node.attrs, self.in_test));
        self.record_vis(&node.vis, "struct");
        visit::visit_item_struct(self, node);
    }

    fn visit_item_enum(&mut self, node: &'ast ItemEnum) {
        self.allows
            .extend(extract_allow_attrs(&node.attrs, self.in_test));
        self.record_vis(&node.vis, "enum");
        visit::visit_item_enum(self, node);
    }

    fn visit_item_type(&mut self, node: &'ast ItemType) {
        self.allows
            .extend(extract_allow_attrs(&node.attrs, self.in_test));
        self.record_vis(&node.vis, "type");
        visit::visit_item_type(self, node);
    }

    fn visit_item_const(&mut self, node: &'ast ItemConst) {
        self.allows
            .extend(extract_allow_attrs(&node.attrs, self.in_test));
        self.record_vis(&node.vis, "const");
        visit::visit_item_const(self, node);
    }

    fn visit_item_impl(&mut self, node: &'ast ItemImpl) {
        let prev_test = self.in_test;
        let is_test = prev_test || has_test_attr(&node.attrs);
        self.allows
            .extend(extract_allow_attrs(&node.attrs, is_test));
        self.in_test = is_test;

        let prev_impl = self.impl_context.take();
        self.impl_context = Some(format_type_short(&node.self_ty));
        visit::visit_item_impl(self, node);
        self.impl_context = prev_impl;
        self.in_test = prev_test;
    }

    fn visit_item_fn(&mut self, node: &'ast ItemFn) {
        let prev = self.in_test;
        let is_test = prev || has_test_attr(&node.attrs);
        self.allows
            .extend(extract_allow_attrs(&node.attrs, is_test));
        if is_test && !prev {
            let sp = node.span();
            self.test_line_ranges.push((sp.start().line, sp.end().line));
        }
        self.in_test = is_test;
        self.record_vis(&node.vis, "fn");

        let name = node.sig.ident.to_string();
        let sp = node.span();
        let line_start = sp.start().line;
        let line_end = sp.end().line;
        let sloc = self.count_sloc_in_range(line_start, line_end);
        let params = node.sig.inputs.len();

        let mut cv = FnComplexityVisitor::new(&name);
        cv.visit_block(&node.block);
        let (cognitive, cyclomatic, max_nesting, try_ops) =
            (cv.cognitive, cv.cyclomatic, cv.max_nesting, cv.try_ops);

        self.functions.push(FunctionMetrics {
            file: self.file_rel.to_string(),
            crate_name: self.crate_name.to_string(),
            top_module: self.top_module.to_string(),
            name: name.clone(),
            qualified_name: name,
            line_start,
            line_end,
            sloc,
            params,
            cognitive,
            cyclomatic,
            max_nesting,
            try_ops,
            is_async: node.sig.asyncness.is_some(),
            is_pub: matches!(node.vis, Visibility::Public(_)),
            is_test: self.is_test_file || is_test,
        });

        visit::visit_item_fn(self, node);
        self.in_test = prev;
    }

    fn visit_impl_item_fn(&mut self, node: &'ast ImplItemFn) {
        let prev = self.in_test;
        let is_test = prev || has_test_attr(&node.attrs);
        self.allows
            .extend(extract_allow_attrs(&node.attrs, is_test));
        self.in_test = is_test;

        let name = node.sig.ident.to_string();
        let qualified = match &self.impl_context {
            Some(ty) => format!("{ty}::{name}"),
            None => name.clone(),
        };
        let sp = node.span();
        let line_start = sp.start().line;
        let line_end = sp.end().line;
        let sloc = self.count_sloc_in_range(line_start, line_end);
        let params = node.sig.inputs.len();

        let mut cv = FnComplexityVisitor::new(&name);
        cv.visit_block(&node.block);
        let (cognitive, cyclomatic, max_nesting, try_ops) =
            (cv.cognitive, cv.cyclomatic, cv.max_nesting, cv.try_ops);

        self.functions.push(FunctionMetrics {
            file: self.file_rel.to_string(),
            crate_name: self.crate_name.to_string(),
            top_module: self.top_module.to_string(),
            name,
            qualified_name: qualified,
            line_start,
            line_end,
            sloc,
            params,
            cognitive,
            cyclomatic,
            max_nesting,
            try_ops,
            is_async: node.sig.asyncness.is_some(),
            is_pub: matches!(node.vis, Visibility::Public(_)),
            is_test: self.is_test_file || is_test,
        });

        visit::visit_impl_item_fn(self, node);
        self.in_test = prev;
    }

    fn visit_expr_method_call(&mut self, node: &'ast ExprMethodCall) {
        let m = node.method.to_string();
        let in_test = self.is_test_file || self.in_test;
        match m.as_str() {
            "unwrap" => {
                if in_test {
                    self.test_unwraps += 1;
                } else {
                    self.prod_unwraps += 1;
                }
            }
            "expect" => {
                if in_test {
                    self.test_expects += 1;
                } else {
                    self.prod_expects += 1;
                }
            }
            "clone" if !in_test => {
                self.prod_clones += 1;
            }
            _ => {}
        }
        visit::visit_expr_method_call(self, node);
    }

    fn visit_expr_macro(&mut self, node: &'ast ExprMacro) {
        let in_test = self.is_test_file || self.in_test;
        if !in_test && let Some(last) = node.mac.path.segments.last() {
            match last.ident.to_string().as_str() {
                "panic" | "unreachable" => self.prod_panics += 1,
                "todo" | "unimplemented" => self.prod_todos += 1,
                _ => {}
            }
        }
        visit::visit_expr_macro(self, node);
    }

    fn visit_expr_unsafe(&mut self, node: &'ast ExprUnsafe) {
        if !(self.is_test_file || self.in_test) {
            self.prod_unsafe_blocks += 1;
        }
        visit::visit_expr_unsafe(self, node);
    }
}

fn format_type_short(ty: &syn::Type) -> String {
    match ty {
        syn::Type::Path(tp) => tp
            .path
            .segments
            .last()
            .map(|s| s.ident.to_string())
            .unwrap_or_else(|| "Self".to_string()),
        syn::Type::Reference(r) => format_type_short(&r.elem),
        _ => "Impl".to_string(),
    }
}

fn flatten_tokens(stream: TokenStream, out: &mut Vec<(String, usize)>) {
    for tt in stream {
        match tt {
            TokenTree::Group(g) => {
                let line = g.span().start().line;
                let (open, close) = match g.delimiter() {
                    proc_macro2::Delimiter::Parenthesis => ("(", ")"),
                    proc_macro2::Delimiter::Brace => ("{", "}"),
                    proc_macro2::Delimiter::Bracket => ("[", "]"),
                    proc_macro2::Delimiter::None => ("", ""),
                };
                if !open.is_empty() {
                    out.push((open.to_string(), line));
                }
                flatten_tokens(g.stream(), out);
                if !close.is_empty() {
                    out.push((close.to_string(), g.span().end().line));
                }
            }
            TokenTree::Ident(id) => out.push((id.to_string(), id.span().start().line)),
            TokenTree::Punct(p) => out.push((p.as_char().to_string(), p.span().start().line)),
            TokenTree::Literal(lit) => {
                let s = lit.to_string();
                let norm = if s.starts_with('"') || s.starts_with("r#") {
                    "$STR".to_string()
                } else {
                    s
                };
                out.push((norm, lit.span().start().line));
            }
        }
    }
}

fn is_in_ranges(line: usize, ranges: &[(usize, usize)]) -> bool {
    ranges.iter().any(|&(s, e)| line >= s && line <= e)
}

fn compute_mi(sloc: usize, avg_cc: f64, total_tokens: usize, unique_tokens: usize) -> f64 {
    if sloc == 0 {
        return 100.0;
    }
    let v = (total_tokens.max(1) as f64) * (unique_tokens.max(2) as f64).log2();
    let raw = 171.0 - 5.2 * v.max(1.0).ln() - 0.23 * avg_cc - 16.2 * (sloc as f64).ln();
    ((raw / 171.0) * 100.0).clamp(0.0, 100.0)
}

fn detect_clones(
    chunks: &[TokenChunk],
    file_contents: &HashMap<String, Vec<String>>,
) -> Vec<CloneCluster> {
    const WINDOW: usize = 65;
    let mut buckets: HashMap<u64, Vec<(usize, usize)>> = HashMap::new();

    for (ci, chunk) in chunks.iter().enumerate() {
        if chunk.tokens.len() < WINDOW {
            continue;
        }
        let mut i = 0;
        while i + WINDOW <= chunk.tokens.len() {
            let mut h: u64 = 14695981039346656037;
            for j in 0..WINDOW {
                for b in chunk.tokens[i + j].0.as_bytes() {
                    h ^= *b as u64;
                    h = h.wrapping_mul(1099511628211);
                }
                h ^= 0xff;
                h = h.wrapping_mul(1099511628211);
            }
            buckets.entry(h).or_default().push((ci, i));
            i += 5;
        }
    }

    type TokenSpan = (usize, usize, usize);
    let mut used_positions: HashSet<(usize, usize)> = HashSet::new();
    let mut raw_clusters: Vec<(usize, Vec<TokenSpan>)> = Vec::new();

    let mut candidate_hashes: Vec<(u64, usize)> = buckets
        .iter()
        .filter(|(_, v)| v.len() >= 2)
        .map(|(&h, v)| (h, v.len()))
        .collect();
    candidate_hashes.sort_by_key(|a| std::cmp::Reverse(a.1));

    for (h, _) in candidate_hashes {
        let positions = &buckets[&h];
        let mut valid: Vec<(usize, usize)> = Vec::new();
        for &(ci, pos) in positions {
            if used_positions.contains(&(ci, pos)) {
                continue;
            }
            if valid
                .iter()
                .any(|&(oci, opos)| oci == ci && opos.abs_diff(pos) < WINDOW)
            {
                continue;
            }
            if let Some(&(fci, fpos)) = valid.first() {
                let same = (0..WINDOW)
                    .all(|k| chunks[fci].tokens[fpos + k].0 == chunks[ci].tokens[pos + k].0);
                if !same {
                    continue;
                }
            }
            valid.push((ci, pos));
        }
        if valid.len() < 2 {
            continue;
        }
        let mut ext = WINDOW;
        loop {
            if !valid
                .iter()
                .all(|&(ci, pos)| pos + ext < chunks[ci].tokens.len())
            {
                break;
            }
            let first_tok = &chunks[valid[0].0].tokens[valid[0].1 + ext].0;
            if valid
                .iter()
                .all(|&(ci, pos)| &chunks[ci].tokens[pos + ext].0 == first_tok)
            {
                ext += 1;
            } else {
                break;
            }
        }
        for &(ci, pos) in &valid {
            let mut k = 0;
            while k < ext {
                used_positions.insert((ci, pos + k));
                k += 5;
            }
        }
        let occs = valid
            .into_iter()
            .map(|(ci, pos)| (ci, pos, pos + ext - 1))
            .collect();
        raw_clusters.push((ext, occs));
    }

    let mut clusters: Vec<CloneCluster> = Vec::new();
    for (tok_len, occs) in raw_clusters {
        let mut crate_set: BTreeSet<String> = BTreeSet::new();
        let mut occurrences: Vec<CloneOccurrence> = Vec::new();
        for (ci, s_tok, e_tok) in occs {
            let chunk = &chunks[ci];
            let line_start = chunk.tokens[s_tok].1;
            let line_end = chunk.tokens[e_tok].1;
            if line_end.saturating_sub(line_start) < 6 {
                continue;
            }
            crate_set.insert(chunk.crate_name.clone());
            occurrences.push(CloneOccurrence {
                file: chunk.file.clone(),
                crate_name: chunk.crate_name.clone(),
                line_start,
                line_end,
            });
        }
        if occurrences.len() < 2 {
            continue;
        }
        let first = &occurrences[0];
        let snippet = file_contents
            .get(&first.file)
            .map(|lines| {
                let s = first.line_start.saturating_sub(1);
                let e = first.line_end.min(lines.len()).min(s + 18);
                lines[s..e].join("\n")
            })
            .unwrap_or_default();

        let trimmed = snippet.trim();
        if trimmed.starts_with("use ")
            || trimmed.starts_with("pub mod ")
            || trimmed.starts_with("mod ")
            || trimmed.starts_with("pub use ")
            || trimmed.starts_with("#![")
        {
            continue;
        }

        let overlaps_existing = clusters.iter().any(|existing| {
            existing.occurrences.iter().any(|eo| {
                occurrences.iter().any(|no| {
                    eo.file == no.file
                        && !(no.line_end < eo.line_start || no.line_start > eo.line_end)
                })
            })
        });
        if overlaps_existing {
            continue;
        }

        let crates: Vec<String> = crate_set.into_iter().collect();
        let cross_crate = crates.len() > 1;
        clusters.push(CloneCluster {
            id: 0,
            token_count: tok_len,
            cross_crate,
            crates,
            occurrences,
            snippet,
        });
    }

    clusters.sort_by(|a, b| {
        b.cross_crate.cmp(&a.cross_crate).then_with(|| {
            (b.token_count * b.occurrences.len()).cmp(&(a.token_count * a.occurrences.len()))
        })
    });
    clusters.truncate(80);
    for (idx, c) in clusters.iter_mut().enumerate() {
        c.id = idx + 1;
    }
    clusters
}

fn derive_module_info(
    rel_to_crate: &str,
    crate_name: &str,
    extra_test_crates: &HashSet<String>,
) -> (String, String, bool) {
    let parts: Vec<&str> = rel_to_crate.split('/').collect();
    let file_stem = parts
        .last()
        .map(|s| s.trim_end_matches(".rs"))
        .unwrap_or("");
    let is_test_filename = matches!(file_stem, "tests" | "test" | "test_helpers" | "test_utils")
        || file_stem.ends_with("_tests")
        || file_stem.ends_with("_test");
    let is_test_dir = parts
        .first()
        .map(|s| matches!(*s, "tests" | "benches" | "examples"))
        .unwrap_or(false)
        || rel_to_crate.contains("/tests/");
    let is_test_file =
        is_default_test_crate(crate_name, extra_test_crates) || is_test_dir || is_test_filename;

    let (module_path, top_module) = if parts.first() == Some(&"src") && parts.len() >= 2 {
        let mut segs: Vec<String> = parts[1..]
            .iter()
            .map(|s| s.trim_end_matches(".rs").to_string())
            .collect();
        if matches!(
            segs.last().map(|s| s.as_str()),
            Some("mod" | "lib" | "main")
        ) {
            segs.pop();
        }
        if segs.is_empty() {
            ("crate".to_string(), "(root)".to_string())
        } else {
            let top = segs[0].clone();
            (segs.join("::"), top)
        }
    } else {
        let joined = parts.join("::").trim_end_matches(".rs").to_string();
        let top = parts
            .first()
            .map(|s| (*s).to_string())
            .unwrap_or_else(|| "(other)".to_string());
        (joined, top)
    };

    (module_path, top_module, is_test_file)
}

pub fn analyze_workspace(ws: &WorkspaceMeta, extra_test_crates: &HashSet<String>) -> AstAnalysis {
    let workspace_crate_idents: HashMap<String, String> = ws
        .crates
        .keys()
        .map(|name| (name.replace('-', "_"), name.clone()))
        .collect();

    // Collect (abs_path, rel_to_ws, rel_to_crate, crate_name)
    let mut targets: Vec<(PathBuf, String, String, String)> = Vec::new();
    let mut seen_paths: HashSet<PathBuf> = HashSet::new();

    for (crate_name, cm) in &ws.crates {
        for entry in WalkDir::new(&cm.root_dir)
            .into_iter()
            .filter_entry(|e| {
                let name = e.file_name().to_string_lossy();
                name != "target" && name != ".git" && name != "node_modules"
            })
            .filter_map(|e| e.ok())
        {
            let p = entry.path();
            if p.is_file() && p.extension().and_then(|s| s.to_str()) == Some("rs") {
                let abs = p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
                if !seen_paths.insert(abs.clone()) {
                    continue;
                }
                let rel_ws = abs
                    .strip_prefix(&ws.workspace_root)
                    .unwrap_or(&abs)
                    .to_string_lossy()
                    .replace('\\', "/");
                let rel_crate = abs
                    .strip_prefix(&cm.root_dir)
                    .unwrap_or(&abs)
                    .to_string_lossy()
                    .replace('\\', "/");
                targets.push((abs, rel_ws, rel_crate, crate_name.clone()));
            }
        }
    }
    targets.sort_by(|a, b| a.1.cmp(&b.1));

    let results: Vec<_> = targets
        .par_iter()
        .map(|(abs, rel_ws, rel_crate, crate_name)| {
            let content = match fs::read_to_string(abs) {
                Ok(c) => c,
                Err(e) => {
                    return Err(ParseError {
                        path: rel_ws.clone(),
                        error: e.to_string(),
                    });
                }
            };
            let parsed = match syn::parse_file(&content) {
                Ok(f) => f,
                Err(e) => {
                    return Err(ParseError {
                        path: rel_ws.clone(),
                        error: e.to_string(),
                    });
                }
            };

            let (module_path, top_module, is_test_file) =
                derive_module_info(rel_crate, crate_name, extra_test_crates);
            let lines: Vec<&str> = content.lines().collect();
            let total_lines = lines.len();
            let mut blank_lines: usize = 0;
            let mut comment_lines: usize = 0;
            let mut sloc: usize = 0;
            for l in &lines {
                let t = l.trim();
                if t.is_empty() {
                    blank_lines += 1;
                } else if t.starts_with("//") {
                    comment_lines += 1;
                } else {
                    sloc += 1;
                }
            }

            let mut visitor = FileAstVisitor {
                file_rel: rel_ws,
                crate_name,
                top_module: &top_module,
                is_test_file,
                workspace_crate_idents: &workspace_crate_idents,
                in_test: is_test_file,
                impl_context: None,
                source_lines: &lines,
                functions: Vec::new(),
                test_line_ranges: Vec::new(),
                pub_traits: 0,
                pub_structs: 0,
                pub_enums: 0,
                pub_fns: 0,
                pub_types: 0,
                pub_crate_items: 0,
                private_items: 0,
                prod_unwraps: 0,
                prod_expects: 0,
                prod_panics: 0,
                prod_todos: 0,
                prod_clones: 0,
                prod_unsafe_blocks: 0,
                test_unwraps: 0,
                test_expects: 0,
                allows: Vec::new(),
                internal_module_imports: BTreeSet::new(),
                workspace_imports: BTreeMap::new(),
                external_crates: BTreeSet::new(),
            };

            visitor
                .allows
                .extend(extract_allow_attrs(&parsed.attrs, is_test_file));
            visitor.visit_file(&parsed);

            let (prod_sloc, test_sloc) = if is_test_file {
                (0, sloc)
            } else {
                let mut t_sloc = 0;
                for (idx, l) in lines.iter().enumerate() {
                    let ln = idx + 1;
                    let t = l.trim();
                    if !t.is_empty()
                        && !t.starts_with("//")
                        && is_in_ranges(ln, &visitor.test_line_ranges)
                    {
                        t_sloc += 1;
                    }
                }
                (sloc.saturating_sub(t_sloc), t_sloc)
            };

            let prod_fns: Vec<&FunctionMetrics> =
                visitor.functions.iter().filter(|f| !f.is_test).collect();
            let prod_fn_count = prod_fns.len();
            let test_fn_count = visitor.functions.len() - prod_fn_count;
            let prod_cognitive_sum: usize = prod_fns.iter().map(|f| f.cognitive).sum();
            let prod_cognitive_max: usize = prod_fns.iter().map(|f| f.cognitive).max().unwrap_or(0);
            let prod_cyclomatic_sum: usize = prod_fns.iter().map(|f| f.cyclomatic).sum();
            let prod_cyclomatic_max: usize =
                prod_fns.iter().map(|f| f.cyclomatic).max().unwrap_or(0);
            let prod_max_nesting: usize = prod_fns.iter().map(|f| f.max_nesting).max().unwrap_or(0);
            let total_cognitive_sum: usize = visitor.functions.iter().map(|f| f.cognitive).sum();
            let total_cognitive_max: usize = visitor
                .functions
                .iter()
                .map(|f| f.cognitive)
                .max()
                .unwrap_or(0);

            let mut all_tokens: Vec<(String, usize)> = Vec::new();
            if let Ok(ts) = content.parse::<TokenStream>() {
                flatten_tokens(ts, &mut all_tokens);
            }
            let prod_tokens: Vec<(String, usize)> = if is_test_file {
                Vec::new()
            } else {
                all_tokens
                    .into_iter()
                    .filter(|&(_, ln)| !is_in_ranges(ln, &visitor.test_line_ranges))
                    .collect()
            };

            let unique_prod_tokens: HashSet<&str> =
                prod_tokens.iter().map(|(t, _)| t.as_str()).collect();
            let avg_cc = if prod_fn_count > 0 {
                prod_cyclomatic_sum as f64 / prod_fn_count as f64
            } else {
                1.0
            };
            let mi = compute_mi(
                if prod_sloc > 0 { prod_sloc } else { sloc },
                avg_cc,
                prod_tokens.len().max(1),
                unique_prod_tokens.len().max(2),
            );

            let clone_chunk = if !is_test_file && prod_tokens.len() >= 65 {
                Some(TokenChunk {
                    file: rel_ws.clone(),
                    crate_name: crate_name.clone(),
                    tokens: prod_tokens,
                })
            } else {
                None
            };

            let fm = RawFileMetrics {
                path: rel_ws.clone(),
                crate_name: crate_name.clone(),
                module_path,
                top_module: top_module.clone(),
                is_test_file,
                total_lines,
                sloc,
                prod_sloc,
                test_sloc,
                comment_lines,
                blank_lines,
                fn_count: visitor.functions.len(),
                prod_fn_count,
                test_fn_count,
                prod_cognitive_sum,
                prod_cognitive_max,
                prod_cyclomatic_sum,
                prod_cyclomatic_max,
                prod_max_nesting,
                total_cognitive_sum,
                total_cognitive_max,
                maintainability_index: (mi * 10.0).round() / 10.0,
                pub_traits: visitor.pub_traits,
                pub_structs: visitor.pub_structs,
                pub_enums: visitor.pub_enums,
                pub_fns: visitor.pub_fns,
                pub_types: visitor.pub_types,
                pub_crate_items: visitor.pub_crate_items,
                private_items: visitor.private_items,
                prod_unwraps: visitor.prod_unwraps,
                prod_expects: visitor.prod_expects,
                prod_panics: visitor.prod_panics,
                prod_todos: visitor.prod_todos,
                prod_clones: visitor.prod_clones,
                prod_unsafe_blocks: visitor.prod_unsafe_blocks,
                test_unwraps: visitor.test_unwraps,
                test_expects: visitor.test_expects,
                allows: visitor.allows,
                internal_module_imports: visitor.internal_module_imports.into_iter().collect(),
                workspace_imports: visitor
                    .workspace_imports
                    .into_iter()
                    .map(|(k, v)| (k, v.into_iter().collect()))
                    .collect(),
                external_crates: visitor.external_crates.into_iter().collect(),
            };

            let funcs = visitor.functions;
            let owned_lines: Vec<String> = lines.iter().map(|s| (*s).to_string()).collect();
            Ok((fm, funcs, clone_chunk, (rel_ws.clone(), owned_lines)))
        })
        .collect();

    let mut files = Vec::new();
    let mut functions = Vec::new();
    let mut chunks = Vec::new();
    let mut file_contents: HashMap<String, Vec<String>> = HashMap::new();
    let mut parse_errors = Vec::new();

    for res in results {
        match res {
            Ok((fm, fns, chunk, (rel, lines))) => {
                files.push(fm);
                functions.extend(fns);
                if let Some(c) = chunk {
                    chunks.push(c);
                }
                file_contents.insert(rel, lines);
            }
            Err(e) => parse_errors.push(e),
        }
    }

    let clones = detect_clones(&chunks, &file_contents);
    AstAnalysis {
        files,
        functions,
        clones,
        parse_errors,
    }
}

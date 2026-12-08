// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Checks every compiled OpenTofu graph against the checked-in provider schema
//! snapshots (`crates/*/tests/schema*.txt`).

use crate::examples;

use nemoclaw_sdk::{
    compile::{Generations, compile, compile_runtime, compile_teardown},
    config::Document,
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};

const RESOURCE_META_ARGUMENTS: &[&str] = &[
    "connection",
    "count",
    "depends_on",
    "for_each",
    "lifecycle",
    "provider",
    "provisioner",
];

const DATA_META_ARGUMENTS: &[&str] = &["count", "depends_on", "for_each", "lifecycle", "provider"];

const PROVIDER_META_ARGUMENTS: &[&str] = &["alias"];

const EXTERNAL_PROVIDERS: &[&str] = &["docker", "helm"];

const BUILTIN_RESOURCES: &[&str] = &["terraform_data"];

#[derive(Clone, Debug, Default)]
struct ProviderSchemas {
    known_providers: BTreeSet<String>,
    providers: BTreeMap<String, BlockSchema>,
    resources: BTreeMap<String, BlockSchema>,
    data_sources: BTreeMap<String, BlockSchema>,
}

#[derive(Clone, Debug, Default)]
struct BlockSchema {
    attributes: BTreeMap<String, AttributeSchema>,
    blocks: BTreeMap<String, NestedBlockSchema>,
}

#[derive(Clone, Debug)]
struct AttributeSchema {
    attr_type: AttrType,
    constraint: Constraint,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Constraint {
    Required,
    Optional,
    OptionalComputed,
    Computed,
}

#[derive(Clone, Debug)]
enum AttrType {
    String,
    Number,
    Bool,
    Any,
    List(Box<AttrType>),
    Set(Box<AttrType>),
    Map(Box<AttrType>),
    Object(BTreeMap<String, AttrType>),
    Tuple(Vec<AttrType>),
    Nested(BlockMode, BlockSchema),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BlockMode {
    Single,
    List,
    Set,
    Map,
    Group,
    Optional,
}

#[derive(Clone, Debug)]
struct NestedBlockSchema {
    mode: BlockMode,
    block: BlockSchema,
}

fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn snapshot_files() -> Vec<PathBuf> {
    let crates_dir = workspace_root().join("crates");
    let mut files = Vec::new();
    for entry in std::fs::read_dir(&crates_dir).unwrap() {
        let entry = entry.unwrap();
        let tests_dir = entry.path().join("tests");
        if !tests_dir.is_dir() {
            continue;
        }
        for test_entry in std::fs::read_dir(&tests_dir).unwrap() {
            let path = test_entry.unwrap().path();
            let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
                continue;
            };
            if name.starts_with("schema") && name.ends_with(".txt") {
                files.push(path);
            }
        }
    }
    files.sort();
    files
}

fn load_provider_schemas() -> ProviderSchemas {
    let mut schemas = ProviderSchemas::default();
    let files = snapshot_files();
    assert!(
        !files.is_empty(),
        "expected provider schema snapshots under crates/*/tests/schema*.txt"
    );
    for path in files {
        let content = std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
        parse_snapshot(&content, &mut schemas)
            .unwrap_or_else(|error| panic!("parse {}: {error}", path.display()));
    }
    schemas
}

fn parse_snapshot(content: &str, schemas: &mut ProviderSchemas) -> Result<(), String> {
    let lines: Vec<&str> = content.lines().collect();
    let mut index = 0;
    while index < lines.len() {
        let raw = lines[index];
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            index += 1;
            continue;
        }
        let indent = leading_spaces(raw);
        if indent != 0 {
            return Err(format!(
                "line {}: unexpected indentation at top level: {raw}",
                index + 1
            ));
        }
        if let Some(name) = parse_header(trimmed, "provider ") {
            index += 1;
            let block = parse_block(&lines, &mut index, 2)?;
            schemas.known_providers.insert(name.to_owned());
            if schemas.providers.insert(name.to_owned(), block).is_some() {
                return Err(format!("duplicate provider schema `{name}`"));
            }
        } else if parse_header(trimmed, "provider_meta ").is_some() {
            index += 1;
            skip_indented(&lines, &mut index, 2);
        } else if let Some(name) = parse_header(trimmed, "resource ") {
            index += 1;
            let block = parse_block(&lines, &mut index, 2)?;
            if schemas.resources.insert(name.to_owned(), block).is_some() {
                return Err(format!("duplicate resource schema `{name}`"));
            }
        } else if let Some(name) = parse_header(trimmed, "data ") {
            index += 1;
            let block = parse_block(&lines, &mut index, 2)?;
            if schemas
                .data_sources
                .insert(name.to_owned(), block)
                .is_some()
            {
                return Err(format!("duplicate data source schema `{name}`"));
            }
        } else if trimmed.starts_with("function ") {
            index += 1;
            skip_indented(&lines, &mut index, 2);
        } else {
            return Err(format!(
                "line {}: unrecognized top-level line: {trimmed}",
                index + 1
            ));
        }
    }
    Ok(())
}

fn parse_header<'a>(line: &'a str, prefix: &str) -> Option<&'a str> {
    let rest = line.strip_prefix(prefix)?;
    let (name, version) = rest.split_once(" (version ")?;
    version.strip_suffix(')')?;
    Some(name)
}

fn skip_indented(lines: &[&str], index: &mut usize, min_indent: usize) {
    while *index < lines.len() {
        let raw = lines[*index];
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            *index += 1;
            continue;
        }
        if leading_spaces(raw) < min_indent {
            break;
        }
        *index += 1;
    }
}

fn parse_block(
    lines: &[&str],
    index: &mut usize,
    expected_indent: usize,
) -> Result<BlockSchema, String> {
    let mut block = BlockSchema::default();
    while *index < lines.len() {
        let raw = lines[*index];
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            *index += 1;
            continue;
        }
        let indent = leading_spaces(raw);
        if indent < expected_indent {
            break;
        }
        if indent > expected_indent {
            return Err(format!(
                "line {}: expected indent {expected_indent}, got {indent}: {raw}",
                *index + 1
            ));
        }
        if is_description_line(trimmed)
            || trimmed == "deprecated"
            || trimmed.starts_with("block version ")
        {
            *index += 1;
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("block ") {
            let (name, mode_str) = rest.split_once(": ").ok_or_else(|| {
                format!(
                    "line {}: malformed nested block line: {trimmed}",
                    *index + 1
                )
            })?;
            let mode = parse_block_mode(mode_str)
                .ok_or_else(|| format!("line {}: unknown block mode `{mode_str}`", *index + 1))?;
            *index += 1;
            let nested = parse_block(lines, index, expected_indent + 2)?;
            block.blocks.insert(
                name.to_owned(),
                NestedBlockSchema {
                    mode,
                    block: nested,
                },
            );
            continue;
        }
        let (name, rest) = trimmed
            .split_once(": ")
            .ok_or_else(|| format!("line {}: malformed attribute line: {trimmed}", *index + 1))?;
        let (type_str, flags_str) = split_top_level_comma(rest).ok_or_else(|| {
            format!(
                "line {}: missing attribute constraint in `{trimmed}`",
                *index + 1
            )
        })?;
        let constraint = parse_constraint(flags_str)
            .ok_or_else(|| format!("line {}: invalid constraint `{flags_str}`", *index + 1))?;
        *index += 1;
        let attr_type = if let Some(mode_str) = type_str.strip_prefix("nested ") {
            let mode = parse_block_mode(mode_str).ok_or_else(|| {
                format!(
                    "line {}: unknown nested attribute mode `{mode_str}`",
                    *index
                )
            })?;
            let nested = parse_block(lines, index, expected_indent + 2)?;
            AttrType::Nested(mode, nested)
        } else {
            // Skip any indented description lines attached to this attribute.
            skip_descriptions(lines, index, expected_indent + 2);
            parse_type(type_str)?
        };
        block.attributes.insert(
            name.to_owned(),
            AttributeSchema {
                attr_type,
                constraint,
            },
        );
    }
    Ok(block)
}

fn skip_descriptions(lines: &[&str], index: &mut usize, min_indent: usize) {
    while *index < lines.len() {
        let raw = lines[*index];
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            *index += 1;
            continue;
        }
        if leading_spaces(raw) >= min_indent && is_description_line(trimmed) {
            *index += 1;
            continue;
        }
        break;
    }
}

fn is_description_line(trimmed: &str) -> bool {
    trimmed == ">" || trimmed == "md>" || trimmed.starts_with("> ") || trimmed.starts_with("md> ")
}

fn leading_spaces(line: &str) -> usize {
    line.bytes().take_while(|byte| *byte == b' ').count()
}

fn parse_block_mode(mode: &str) -> Option<BlockMode> {
    match mode {
        "single" => Some(BlockMode::Single),
        "list" => Some(BlockMode::List),
        "set" => Some(BlockMode::Set),
        "map" => Some(BlockMode::Map),
        "group" => Some(BlockMode::Group),
        "optional" => Some(BlockMode::Optional),
        _ => None,
    }
}

fn parse_constraint(flags: &str) -> Option<Constraint> {
    let mut required = false;
    let mut optional = false;
    let mut computed = false;
    for flag in flags.split(',').map(str::trim) {
        match flag {
            "required" => required = true,
            "optional" => optional = true,
            "computed" => computed = true,
            "sensitive" | "deprecated" => {}
            _ => return None,
        }
    }
    match (required, optional, computed) {
        (true, false, false) => Some(Constraint::Required),
        (false, true, false) => Some(Constraint::Optional),
        (false, true, true) => Some(Constraint::OptionalComputed),
        (false, false, true) => Some(Constraint::Computed),
        _ => None,
    }
}

fn split_top_level_comma(input: &str) -> Option<(&str, &str)> {
    let mut depth = 0usize;
    for (offset, ch) in input.char_indices() {
        match ch {
            '(' | '{' | '[' => depth += 1,
            ')' | '}' | ']' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => return Some((input[..offset].trim(), input[offset + 1..].trim())),
            _ => {}
        }
    }
    None
}

fn split_top_level_list(input: &str) -> Vec<&str> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let mut parts = Vec::new();
    let mut depth = 0usize;
    let mut start = 0usize;
    for (offset, ch) in trimmed.char_indices() {
        match ch {
            '(' | '{' | '[' => depth += 1,
            ')' | '}' | ']' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                parts.push(trimmed[start..offset].trim());
                start = offset + 1;
            }
            _ => {}
        }
    }
    parts.push(trimmed[start..].trim());
    parts
}

fn parse_type(input: &str) -> Result<AttrType, String> {
    let trimmed = input.trim();
    match trimmed {
        "string" => return Ok(AttrType::String),
        "number" => return Ok(AttrType::Number),
        "bool" => return Ok(AttrType::Bool),
        "any" => return Ok(AttrType::Any),
        _ => {}
    }
    if let Some(inner) = trimmed
        .strip_prefix("list(")
        .and_then(|s| s.strip_suffix(')'))
    {
        return Ok(AttrType::List(Box::new(parse_type(inner)?)));
    }
    if let Some(inner) = trimmed
        .strip_prefix("set(")
        .and_then(|s| s.strip_suffix(')'))
    {
        return Ok(AttrType::Set(Box::new(parse_type(inner)?)));
    }
    if let Some(inner) = trimmed
        .strip_prefix("map(")
        .and_then(|s| s.strip_suffix(')'))
    {
        return Ok(AttrType::Map(Box::new(parse_type(inner)?)));
    }
    if let Some(inner) = trimmed
        .strip_prefix("object({")
        .and_then(|s| s.strip_suffix("})"))
    {
        let mut fields = BTreeMap::new();
        for field in split_top_level_list(inner) {
            let (name, field_type) = field
                .split_once('=')
                .ok_or_else(|| format!("malformed object field `{field}` in `{trimmed}`"))?;
            fields.insert(name.trim().to_owned(), parse_type(field_type)?);
        }
        return Ok(AttrType::Object(fields));
    }
    if let Some(inner) = trimmed
        .strip_prefix("tuple([")
        .and_then(|s| s.strip_suffix("])"))
    {
        let mut items = Vec::new();
        for item in split_top_level_list(inner) {
            items.push(parse_type(item)?);
        }
        return Ok(AttrType::Tuple(items));
    }
    Err(format!("unrecognized attribute type `{trimmed}`"))
}

fn check_graph(schemas: &ProviderSchemas, graph: &Value) -> Vec<String> {
    let mut errors = Vec::new();
    if let Some(providers) = graph.get("provider").and_then(Value::as_object) {
        for (name, config) in providers {
            if EXTERNAL_PROVIDERS.contains(&name.as_str()) {
                continue;
            }
            let Some(schema) = schemas.providers.get(name) else {
                errors.push(format!(
                    "provider.{name}: not declared in any provider schema snapshot"
                ));
                continue;
            };
            match config {
                Value::Object(_) => check_block(
                    &format!("provider.{name}"),
                    schema,
                    config,
                    PROVIDER_META_ARGUMENTS,
                    &mut errors,
                ),
                Value::Array(entries) => {
                    for (idx, entry) in entries.iter().enumerate() {
                        check_block(
                            &format!("provider.{name}[{idx}]"),
                            schema,
                            entry,
                            PROVIDER_META_ARGUMENTS,
                            &mut errors,
                        );
                    }
                }
                _ => errors.push(format!("provider.{name}: expected object or array")),
            }
        }
    }
    if let Some(resources) = graph.get("resource").and_then(Value::as_object) {
        for (kind, instances) in resources {
            if BUILTIN_RESOURCES.contains(&kind.as_str()) || is_external_kind(kind) {
                continue;
            }
            let Some(schema) = schemas.resources.get(kind) else {
                errors.push(format!(
                    "resource.{kind}: not declared in any provider schema snapshot"
                ));
                continue;
            };
            let Some(instances) = instances.as_object() else {
                errors.push(format!("resource.{kind}: expected map of instances"));
                continue;
            };
            for (name, body) in instances {
                check_block(
                    &format!("resource.{kind}.{name}"),
                    schema,
                    body,
                    RESOURCE_META_ARGUMENTS,
                    &mut errors,
                );
            }
        }
    }
    if let Some(data_sources) = graph.get("data").and_then(Value::as_object) {
        for (kind, instances) in data_sources {
            if is_external_kind(kind) {
                continue;
            }
            let Some(schema) = schemas.data_sources.get(kind) else {
                errors.push(format!(
                    "data.{kind}: not declared in any provider schema snapshot"
                ));
                continue;
            };
            let Some(instances) = instances.as_object() else {
                errors.push(format!("data.{kind}: expected map of instances"));
                continue;
            };
            for (name, body) in instances {
                check_block(
                    &format!("data.{kind}.{name}"),
                    schema,
                    body,
                    DATA_META_ARGUMENTS,
                    &mut errors,
                );
            }
        }
    }
    errors
}

fn is_external_kind(kind: &str) -> bool {
    kind.split_once('_')
        .is_some_and(|(prefix, _)| EXTERNAL_PROVIDERS.contains(&prefix))
}

fn check_block(
    context: &str,
    schema: &BlockSchema,
    value: &Value,
    meta_arguments: &[&str],
    errors: &mut Vec<String>,
) {
    let Some(object) = value.as_object() else {
        errors.push(format!("{context}: expected JSON object"));
        return;
    };
    for (key, val) in object {
        if meta_arguments.contains(&key.as_str()) {
            continue;
        }
        if let Some(attr) = schema.attributes.get(key) {
            if attr.constraint == Constraint::Computed {
                errors.push(format!(
                    "{context}.{key}: attribute is computed and cannot be written"
                ));
                continue;
            }
            if val.is_null() {
                if attr.constraint == Constraint::Required {
                    errors.push(format!("{context}.{key}: required attribute is null"));
                }
                continue;
            }
            check_attr_value(&format!("{context}.{key}"), &attr.attr_type, val, errors);
        } else if let Some(nested) = schema.blocks.get(key) {
            check_nested_block(
                &format!("{context}.{key}"),
                nested.mode,
                &nested.block,
                val,
                errors,
            );
        } else {
            errors.push(format!(
                "{context}.{key}: attribute or block is not declared in provider schema"
            ));
        }
    }
    for (name, attr) in &schema.attributes {
        if attr.constraint == Constraint::Required && !object.contains_key(name) {
            errors.push(format!("{context}.{name}: required attribute is missing"));
        }
    }
    for (name, nested) in &schema.blocks {
        if nested.mode == BlockMode::Single && !object.contains_key(name) {
            errors.push(format!(
                "{context}.{name}: required single block is missing"
            ));
        }
    }
}

fn check_nested_block(
    context: &str,
    mode: BlockMode,
    block: &BlockSchema,
    value: &Value,
    errors: &mut Vec<String>,
) {
    if value.is_null() {
        if mode == BlockMode::Single {
            errors.push(format!("{context}: required single block is null"));
        }
        return;
    }
    if is_whole_interpolation(value) {
        return;
    }
    match mode {
        BlockMode::Single | BlockMode::Optional | BlockMode::Group => match value {
            Value::Object(_) => check_block(context, block, value, &[], errors),
            Value::Array(items) => {
                if mode == BlockMode::Single && items.is_empty() {
                    errors.push(format!("{context}: required single block is empty"));
                }
                if matches!(mode, BlockMode::Single | BlockMode::Optional) && items.len() > 1 {
                    errors.push(format!("{context}: expected at most one nested block"));
                }
                for (idx, item) in items.iter().enumerate() {
                    check_block(&format!("{context}[{idx}]"), block, item, &[], errors);
                }
            }
            _ => errors.push(format!(
                "{context}: expected object or array for nested block"
            )),
        },
        BlockMode::List | BlockMode::Set => match value {
            Value::Array(items) => {
                for (idx, item) in items.iter().enumerate() {
                    check_block(&format!("{context}[{idx}]"), block, item, &[], errors);
                }
            }
            Value::Object(_) => check_block(context, block, value, &[], errors),
            _ => errors.push(format!(
                "{context}: expected array or object for block list"
            )),
        },
        BlockMode::Map => match value {
            Value::Object(entries) => {
                for (entry_key, entry_val) in entries {
                    check_block(
                        &format!("{context}.{entry_key}"),
                        block,
                        entry_val,
                        &[],
                        errors,
                    );
                }
            }
            _ => errors.push(format!("{context}: expected map object for block map")),
        },
    }
}

fn check_attr_value(context: &str, attr_type: &AttrType, value: &Value, errors: &mut Vec<String>) {
    if value.is_null() {
        return;
    }
    if !matches!(attr_type, AttrType::String | AttrType::Any) && is_whole_interpolation(value) {
        return;
    }
    match attr_type {
        AttrType::String => {
            if !value.is_string() {
                errors.push(format!("{context}: expected string"));
            }
        }
        AttrType::Number => {
            if !value.is_number() {
                errors.push(format!("{context}: expected number"));
            }
        }
        AttrType::Bool => {
            if !value.is_boolean() {
                errors.push(format!("{context}: expected boolean"));
            }
        }
        AttrType::Any => {}
        AttrType::List(inner) | AttrType::Set(inner) => match value {
            Value::Array(items) => {
                for (idx, item) in items.iter().enumerate() {
                    check_attr_value(&format!("{context}[{idx}]"), inner, item, errors);
                }
            }
            _ => errors.push(format!("{context}: expected array")),
        },
        AttrType::Map(inner) => match value {
            Value::Object(entries) => {
                for (entry_key, entry_val) in entries {
                    check_attr_value(&format!("{context}.{entry_key}"), inner, entry_val, errors);
                }
            }
            _ => errors.push(format!("{context}: expected object map")),
        },
        AttrType::Object(fields) => match value {
            Value::Object(entries) => {
                for (entry_key, entry_val) in entries {
                    let Some(field_type) = fields.get(entry_key) else {
                        errors.push(format!(
                            "{context}.{entry_key}: field is not declared in object schema"
                        ));
                        continue;
                    };
                    check_attr_value(
                        &format!("{context}.{entry_key}"),
                        field_type,
                        entry_val,
                        errors,
                    );
                }
                for field_name in fields.keys() {
                    if !entries.contains_key(field_name) {
                        errors.push(format!("{context}.{field_name}: object field is missing"));
                    }
                }
            }
            _ => errors.push(format!("{context}: expected JSON object")),
        },
        AttrType::Tuple(types) => match value {
            Value::Array(items) => {
                if items.len() != types.len() {
                    errors.push(format!(
                        "{context}: expected tuple of {} elements, got {}",
                        types.len(),
                        items.len()
                    ));
                }
                for (idx, (item, item_type)) in items.iter().zip(types.iter()).enumerate() {
                    check_attr_value(&format!("{context}[{idx}]"), item_type, item, errors);
                }
            }
            _ => errors.push(format!("{context}: expected tuple array")),
        },
        AttrType::Nested(mode, block) => {
            check_nested_block(context, *mode, block, value, errors);
        }
    }
}

fn is_whole_interpolation(value: &Value) -> bool {
    value.as_str().is_some_and(is_whole_interpolation_str)
}

fn is_whole_interpolation_str(text: &str) -> bool {
    let Some(rest) = text.strip_prefix("${") else {
        return false;
    };
    let mut depth = 1usize;
    let mut in_quotes = false;
    let mut escaped = false;
    for (offset, ch) in rest.char_indices() {
        if in_quotes {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_quotes = false;
            }
            continue;
        }
        match ch {
            '"' => in_quotes = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return !rest[..offset].trim().is_empty()
                        && offset + ch.len_utf8() == rest.len();
                }
            }
            _ => {}
        }
    }
    false
}

fn all_generations() -> Generations {
    [
        "workspace",
        "provider",
        "sandbox",
        "managed_gateway",
        "kubernetes_gateway",
        "kubernetes_storage",
        "inference_service",
        "ollama_service",
        "ollama_proxy",
        "container_service",
    ]
    .map(|key| (key.into(), "a".repeat(32)))
    .into()
}

fn compiled_resource_addresses(graph: &Value) -> BTreeSet<String> {
    let mut addresses = BTreeSet::new();
    if let Some(resources) = graph.get("resource").and_then(Value::as_object) {
        for (kind, instances) in resources {
            if let Some(instances) = instances.as_object() {
                for name in instances.keys() {
                    addresses.insert(format!("{kind}.{name}"));
                }
            }
        }
    }
    addresses
}

fn check_document(
    schemas: &ProviderSchemas,
    label: &str,
    document: &Document,
    generations: &Generations,
    failures: &mut Vec<String>,
) {
    let graph = compile(document, generations, "0.1.0")
        .unwrap_or_else(|error| panic!("compile {label}: {error}"));
    for error in check_graph(schemas, &graph) {
        failures.push(format!("{label} (apply): {error}"));
    }
    let established = compiled_resource_addresses(&graph);
    let teardown = compile_teardown(document, generations, "0.1.0", &established)
        .unwrap_or_else(|error| panic!("compile_teardown {label}: {error}"));
    for error in check_graph(schemas, &teardown.graph) {
        failures.push(format!("{label} (teardown): {error}"));
    }
    if document.has_runtime() {
        let runtime = compile_runtime(document, generations, "0.1.0")
            .unwrap_or_else(|error| panic!("compile_runtime {label}: {error}"));
        for error in check_graph(schemas, &runtime) {
            failures.push(format!("{label} (runtime): {error}"));
        }
    }
}

#[test]
fn provider_schema_snapshots_cover_all_five_providers() {
    let schemas = load_provider_schemas();
    let expected: BTreeSet<String> = ["openshell", "fabric", "host", "vllm", "ollama"]
        .into_iter()
        .map(str::to_owned)
        .collect();
    assert_eq!(schemas.known_providers, expected);
    assert!(!schemas.resources.is_empty());
    assert!(!schemas.data_sources.is_empty());
}

#[test]
fn compiled_graphs_match_provider_schema_snapshots() {
    let schemas = load_provider_schemas();
    let generations = all_generations();
    let root = workspace_root();

    let mut files = Vec::new();
    files.extend(examples::yaml_files(&root.join("examples")));
    files.extend(examples::yaml_files(
        &root.join("crates/nemoclaw-e2e/cases"),
    ));
    files.extend(examples::yaml_files(
        &root.join("crates/nemoclaw-sdk/tests/fixtures/config"),
    ));
    assert!(!files.is_empty());

    let mut failures = Vec::new();
    for path in &files {
        let document = Document::parse(std::fs::File::open(path).unwrap())
            .unwrap_or_else(|error| panic!("parse {}: {error}", path.display()));
        check_document(
            &schemas,
            &path.display().to_string(),
            &document,
            &generations,
            &mut failures,
        );
    }

    // Cover optional OpenShell resource attributes (managed and external APF
    // policy authority, gateway mTLS + bearer credentials, and REST/web-search
    // integrations) in case no single checked-in example combines them.
    let mut managed_apf: Value = serde_saphyr::from_str(include_str!(
        "../../../examples/platforms/docker/ollama/dgx-spark/managed-hermes.yaml"
    ))
    .unwrap();
    managed_apf["spec"]["gateway"]["policyAuthority"] = json!({
        "apf": {
            "registration": "managed",
            "endpoint": "https://host.docker.internal:18202",
            "tls": {"ca": {"env": "APF_CA_FILE"}}
        }
    });
    let managed_apf_doc = Document::parse(managed_apf.to_string().as_bytes()).unwrap();
    check_document(
        &schemas,
        "synthetic-managed-apf",
        &managed_apf_doc,
        &generations,
        &mut failures,
    );

    let mut external_mtls: Value = serde_saphyr::from_str(include_str!(
        "../../../examples/agents/fabric-openclaw.yaml"
    ))
    .unwrap();
    external_mtls["spec"]["gateway"]["endpoint"] = json!("https://gateway.example.com:8443");
    external_mtls["spec"]["gateway"]["credential"] = json!({"env": "GATEWAY_TOKEN"});
    external_mtls["spec"]["gateway"]["tls"] = json!({
        "ca": {"env": "GATEWAY_CA"},
        "certificate": {"env": "GATEWAY_CLIENT_CERT"},
        "key": {"env": "GATEWAY_CLIENT_KEY"}
    });
    external_mtls["spec"]["sandboxes"]["assistant"]["integrations"] = json!({
        "search": {
            "kind": "webSearch",
            "provider": "brave",
            "credential": {"env": "SEARCH_KEY"}
        }
    });
    external_mtls["spec"]["sandboxes"]["assistant"]["agent"]["integrationRefs"] = json!(["search"]);
    let external_mtls_doc = Document::parse(external_mtls.to_string().as_bytes()).unwrap();
    check_document(
        &schemas,
        "synthetic-external-mtls-search",
        &external_mtls_doc,
        &generations,
        &mut failures,
    );

    assert!(
        failures.is_empty(),
        "compiled graphs diverge from provider schema snapshots:\n{}",
        failures.join("\n")
    );
}

#[test]
fn renamed_attribute_in_provider_schema_snapshot_fails_check() {
    let mut schemas = load_provider_schemas();
    let sandbox = schemas.resources.get_mut("openshell_sandbox").unwrap();
    let image = sandbox.attributes.remove("image").unwrap();
    sandbox.attributes.insert("container_image".into(), image);

    let document =
        Document::parse(include_bytes!("fixtures/config/local.yaml").as_slice()).unwrap();
    let graph = compile(&document, &all_generations(), "0.1.0").unwrap();
    let errors = check_graph(&schemas, &graph);
    assert!(
        errors
            .iter()
            .any(|error| error.contains("openshell_sandbox") && error.contains(".image")),
        "expected error naming openshell_sandbox.image, got: {errors:?}"
    );
    assert!(
        errors
            .iter()
            .any(|error| error.contains("container_image") && error.contains("required")),
        "expected error naming missing required container_image, got: {errors:?}"
    );
}

#[test]
fn renamed_nested_object_field_in_provider_schema_snapshot_fails_check() {
    let mut schemas = load_provider_schemas();
    let sandbox = schemas.resources.get_mut("openshell_sandbox").unwrap();
    let gateway = sandbox.attributes.get_mut("gateway").unwrap();
    let AttrType::Object(fields) = &mut gateway.attr_type else {
        panic!("expected openshell_sandbox.gateway to be an object attribute");
    };
    let endpoint = fields.remove("endpoint").unwrap();
    fields.insert("url".into(), endpoint);

    let document =
        Document::parse(include_bytes!("fixtures/config/local.yaml").as_slice()).unwrap();
    let graph = compile(&document, &all_generations(), "0.1.0").unwrap();
    let errors = check_graph(&schemas, &graph);
    assert!(
        errors
            .iter()
            .any(|error| error.contains(".gateway.endpoint")),
        "expected error naming .gateway.endpoint, got: {errors:?}"
    );
}

#[test]
fn writing_computed_attribute_or_unknown_resource_fails_check() {
    let schemas = load_provider_schemas();
    let graph = json!({
        "resource": {
            "openshell_workspace": {
                "runtime": {
                    "gateway": {
                        "type": "openshell_gateway",
                        "endpoint": "https://127.0.0.1:8080",
                        "credential_env": "",
                        "kubernetes": "",
                        "tls_ca_env": "",
                        "tls_certificate_env": "",
                        "tls_key_env": ""
                    },
                    "name": "ws",
                    "owner": "owner",
                    "generation": "gen",
                    "id": "cannot-write-computed"
                }
            },
            "openshell_nonexistent": {
                "bad": {}
            }
        }
    });
    let errors = check_graph(&schemas, &graph);
    assert_eq!(
        errors.len(),
        2,
        "expected only computed-attribute and unknown-resource errors, got: {errors:?}"
    );
    assert!(
        errors
            .iter()
            .any(|error| error.contains("openshell_workspace.runtime.id")
                && error.contains("computed")),
        "expected computed-attribute error, got: {errors:?}"
    );
    assert!(
        errors
            .iter()
            .any(|error| error.contains("resource.openshell_nonexistent")),
        "expected unknown-resource error, got: {errors:?}"
    );
}

#[test]
fn wrong_scalar_type_or_escaped_literal_fails_check() {
    let schemas = load_provider_schemas();
    let graph = json!({
        "resource": {
            "openshell_workspace": {
                "bad_types": {
                    "gateway": "$${openshell_gateway.escaped}",
                    "name": ["not-a-string"],
                    "owner": {"not": "a-string"},
                    "generation": "gen"
                }
            }
        },
        "data": {
            "openshell_gateway": {
                "bad_scalars": {
                    "endpoint": "https://127.0.0.1:8080",
                    "required_compute_drivers": ["docker"],
                    "wait_timeout_seconds": "not-a-number",
                    "read_trigger": "not-a-bool"
                }
            }
        }
    });
    let errors = check_graph(&schemas, &graph);
    for needle in [
        "openshell_workspace.bad_types.gateway",
        "openshell_workspace.bad_types.name",
        "openshell_workspace.bad_types.owner",
        "data.openshell_gateway.bad_scalars.wait_timeout_seconds",
        "data.openshell_gateway.bad_scalars.read_trigger",
    ] {
        assert!(
            errors.iter().any(|error| error.contains(needle)),
            "expected error for `{needle}`, got: {errors:?}"
        );
    }

    // A mixed string template or empty interpolation does not evaluate to an object,
    // whereas a whole interpolation (even with nested braces or quoted braces) does.
    let templates = json!({
        "resource": {
            "openshell_workspace": {
                "mixed_prefix": {
                    "gateway": "prefix-${data.openshell_gateway.current.ref}",
                    "name": "ws",
                    "owner": "owner",
                    "generation": "gen"
                },
                "two_interpolations": {
                    "gateway": "${a}-${b}",
                    "name": "ws",
                    "owner": "owner",
                    "generation": "gen"
                },
                "empty_interpolation": {
                    "gateway": "${}",
                    "name": "ws",
                    "owner": "owner",
                    "generation": "gen"
                },
                "nested_braces": {
                    "gateway": "${merge(data.openshell_gateway.current.ref, { note = \"}\" })}",
                    "name": "ws",
                    "owner": "owner",
                    "generation": "gen"
                }
            }
        }
    });
    let template_errors = check_graph(&schemas, &templates);
    for needle in [
        "openshell_workspace.mixed_prefix.gateway",
        "openshell_workspace.two_interpolations.gateway",
        "openshell_workspace.empty_interpolation.gateway",
    ] {
        assert!(
            template_errors.iter().any(|error| error.contains(needle)),
            "expected template error for `{needle}`, got: {template_errors:?}"
        );
    }
    assert!(
        !template_errors
            .iter()
            .any(|error| error.contains("nested_braces")),
        "expected whole interpolation with nested/quoted braces to pass, got: {template_errors:?}"
    );
}

#[test]
fn empty_single_block_and_unmapped_provider_prefix_fail_check() {
    let mut schemas = load_provider_schemas();
    let mut single_block_schema = BlockSchema::default();
    let mut inner = BlockSchema::default();
    inner.attributes.insert(
        "name".into(),
        AttributeSchema {
            attr_type: parse_type("string").unwrap(),
            constraint: Constraint::Required,
        },
    );
    single_block_schema.blocks.insert(
        "only".into(),
        NestedBlockSchema {
            mode: BlockMode::Single,
            block: inner,
        },
    );
    schemas
        .resources
        .insert("openshell_single_block_fixture".into(), single_block_schema);

    let graph = json!({
        "provider": {
            "nemoclaw": {}
        },
        "resource": {
            "openshell_single_block_fixture": {
                "empty": {
                    "only": []
                }
            },
            "nemoclaw_unmapped": {
                "fallback": {}
            }
        },
        "data": {
            "nemoclaw_unmapped_data": {
                "fallback": {}
            }
        }
    });
    let errors = check_graph(&schemas, &graph);
    for needle in [
        "provider.nemoclaw",
        "openshell_single_block_fixture.empty.only",
        "resource.nemoclaw_unmapped",
        "data.nemoclaw_unmapped_data",
    ] {
        assert!(
            errors.iter().any(|error| error.contains(needle)),
            "expected error for `{needle}`, got: {errors:?}"
        );
    }
}

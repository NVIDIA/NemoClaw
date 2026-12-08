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

const RESERVED_REFERENCE_ROOTS: &[&str] = &[
    "count",
    "data",
    "each",
    "local",
    "module",
    "path",
    "provider",
    "self",
    "terraform",
    "var",
];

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
            if block
                .blocks
                .insert(
                    name.to_owned(),
                    NestedBlockSchema {
                        mode,
                        block: nested,
                    },
                )
                .is_some()
                || block.attributes.contains_key(name)
            {
                return Err(format!("duplicate nested block `{name}`"));
            }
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
        if block
            .attributes
            .insert(
                name.to_owned(),
                AttributeSchema {
                    attr_type,
                    constraint,
                },
            )
            .is_some()
            || block.blocks.contains_key(name)
        {
            return Err(format!("duplicate attribute `{name}`"));
        }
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
            let field_name = name.trim();
            if fields
                .insert(field_name.to_owned(), parse_type(field_type)?)
                .is_some()
            {
                return Err(format!(
                    "duplicate object field `{field_name}` in `{trimmed}`"
                ));
            }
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
            check_value_references(
                &format!("provider.{name}"),
                config,
                schemas,
                None,
                &mut errors,
            );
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
                if let Some(instances) = instances.as_object() {
                    for (name, body) in instances {
                        check_block_references(
                            &format!("resource.{kind}.{name}"),
                            body,
                            schemas,
                            None,
                            &mut errors,
                        );
                    }
                }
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
                let context = format!("resource.{kind}.{name}");
                check_block(&context, schema, body, RESOURCE_META_ARGUMENTS, &mut errors);
                check_block_references(&context, body, schemas, Some(schema), &mut errors);
            }
        }
    }
    if let Some(data_sources) = graph.get("data").and_then(Value::as_object) {
        for (kind, instances) in data_sources {
            if is_external_kind(kind) {
                if let Some(instances) = instances.as_object() {
                    for (name, body) in instances {
                        check_block_references(
                            &format!("data.{kind}.{name}"),
                            body,
                            schemas,
                            None,
                            &mut errors,
                        );
                    }
                }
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
                let context = format!("data.{kind}.{name}");
                check_block(&context, schema, body, DATA_META_ARGUMENTS, &mut errors);
                check_block_references(&context, body, schemas, Some(schema), &mut errors);
            }
        }
    }
    if let Some(outputs) = graph.get("output").and_then(Value::as_object) {
        for (name, body) in outputs {
            check_value_references(&format!("output.{name}"), body, schemas, None, &mut errors);
        }
    }
    if let Some(locals) = graph.get("locals") {
        check_value_references("locals", locals, schemas, None, &mut errors);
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
    match mode {
        BlockMode::Single | BlockMode::Optional | BlockMode::Group => match value {
            Value::Object(_) => check_block(context, block, value, &[], errors),
            Value::Array(items) => {
                if mode == BlockMode::Single && items.is_empty() {
                    errors.push(format!("{context}: required single block is empty"));
                }
                if items.len() > 1 {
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
    text.starts_with("${")
        && template_sequence_end(text, 0) == Some(text.len())
        && !text[2..text.len() - 1].trim().is_empty()
}

fn template_sequence_end(source: &str, start: usize) -> Option<usize> {
    let bytes = source.as_bytes();
    let mut depth = 1usize;
    let mut index = start + 2;
    while index < bytes.len() {
        match bytes[index] {
            b'"' => {
                index = template_string_end(source, index + 1)?;
                continue;
            }
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(index + 1);
                }
            }
            _ => {}
        }
        index += 1;
    }
    None
}

fn template_string_end(source: &str, start: usize) -> Option<usize> {
    let bytes = source.as_bytes();
    let mut index = start;
    while index < bytes.len() {
        let rest = &source[index..];
        if rest.starts_with("$${") || rest.starts_with("%%{") {
            index += 3;
        } else if rest.starts_with("${") || rest.starts_with("%{") {
            index = template_sequence_end(source, index)?;
        } else if bytes[index] == b'\\' {
            index += 1;
            if index < source.len() {
                index += source[index..].chars().next().map_or(1, char::len_utf8);
            }
        } else if bytes[index] == b'"' {
            return Some(index + 1);
        } else {
            index += rest.chars().next().map_or(1, char::len_utf8);
        }
    }
    None
}

fn check_block_references(
    context: &str,
    body: &Value,
    schemas: &ProviderSchemas,
    self_schema: Option<&BlockSchema>,
    errors: &mut Vec<String>,
) {
    let Some(object) = body.as_object() else {
        return;
    };
    for (key, val) in object {
        match key.as_str() {
            "lifecycle" => {
                check_lifecycle_references(
                    &format!("{context}.lifecycle"),
                    val,
                    schemas,
                    self_schema,
                    errors,
                );
            }
            "depends_on" => {
                if let Some(items) = val.as_array() {
                    for (idx, item) in items.iter().enumerate() {
                        if let Some(entry) = item.as_str() {
                            check_address_reference(
                                &format!("{context}.depends_on[{idx}]"),
                                entry,
                                schemas,
                                self_schema,
                                false,
                                errors,
                            );
                        }
                    }
                }
            }
            _ => {
                check_value_references(&format!("{context}.{key}"), val, schemas, None, errors);
            }
        }
    }
}

fn check_lifecycle_references(
    context: &str,
    value: &Value,
    schemas: &ProviderSchemas,
    self_schema: Option<&BlockSchema>,
    errors: &mut Vec<String>,
) {
    if let Some(items) = value.as_array() {
        for (idx, item) in items.iter().enumerate() {
            check_lifecycle_references(
                &format!("{context}[{idx}]"),
                item,
                schemas,
                self_schema,
                errors,
            );
        }
        return;
    }
    let Some(object) = value.as_object() else {
        check_value_references(context, value, schemas, self_schema, errors);
        return;
    };
    for (key, val) in object {
        let field_context = format!("{context}.{key}");
        match key.as_str() {
            "replace_triggered_by" => {
                if let Some(items) = val.as_array() {
                    for (idx, item) in items.iter().enumerate() {
                        if let Some(entry) = item.as_str() {
                            check_address_reference(
                                &format!("{field_context}[{idx}]"),
                                entry,
                                schemas,
                                self_schema,
                                true,
                                errors,
                            );
                        }
                    }
                }
            }
            "ignore_changes" => {
                if let Some(items) = val.as_array() {
                    for (idx, item) in items.iter().enumerate() {
                        let Some(entry) = item.as_str() else {
                            continue;
                        };
                        let trimmed = entry.trim();
                        if trimmed.is_empty()
                            || trimmed == "all"
                            || !is_ident_start(trimmed.as_bytes()[0])
                        {
                            continue;
                        }
                        let item_context = format!("{field_context}[{idx}]");
                        let mut segments = Vec::new();
                        let mut nested_indices = Vec::new();
                        let _ = parse_traversal(trimmed, 0, &mut segments, &mut |inner| {
                            nested_indices.push(inner);
                        });
                        for inner in nested_indices {
                            check_expression_references(
                                &item_context,
                                inner,
                                schemas,
                                self_schema,
                                errors,
                            );
                        }
                        if let Some(schema) = self_schema
                            && !segments.is_empty()
                        {
                            check_referenced_path(
                                &item_context,
                                trimmed,
                                schema,
                                &segments,
                                errors,
                            );
                        }
                    }
                }
            }
            _ => {
                check_value_references(&field_context, val, schemas, self_schema, errors);
            }
        }
    }
}

fn check_value_references(
    context: &str,
    value: &Value,
    schemas: &ProviderSchemas,
    self_schema: Option<&BlockSchema>,
    errors: &mut Vec<String>,
) {
    match value {
        Value::String(text) => {
            check_template_references(context, text, schemas, self_schema, errors);
        }
        Value::Array(items) => {
            for (idx, item) in items.iter().enumerate() {
                check_value_references(
                    &format!("{context}[{idx}]"),
                    item,
                    schemas,
                    self_schema,
                    errors,
                );
            }
        }
        Value::Object(entries) => {
            for (key, val) in entries {
                check_value_references(
                    &format!("{context}.{key}"),
                    val,
                    schemas,
                    self_schema,
                    errors,
                );
            }
        }
        _ => {}
    }
}

fn check_template_references(
    context: &str,
    source: &str,
    schemas: &ProviderSchemas,
    self_schema: Option<&BlockSchema>,
    errors: &mut Vec<String>,
) {
    let mut index = 0usize;
    while index < source.len() {
        let rest = &source[index..];
        if rest.starts_with("$${") || rest.starts_with("%%{") {
            index += 3;
        } else if rest.starts_with("${") || rest.starts_with("%{") {
            let Some(end) = template_sequence_end(source, index) else {
                break;
            };
            check_expression_references(
                context,
                &source[index + 2..end - 1],
                schemas,
                self_schema,
                errors,
            );
            index = end;
        } else {
            index += rest.chars().next().map_or(1, char::len_utf8);
        }
    }
}

fn check_expression_references(
    context: &str,
    expr: &str,
    schemas: &ProviderSchemas,
    self_schema: Option<&BlockSchema>,
    errors: &mut Vec<String>,
) {
    let bytes = expr.as_bytes();
    let mut index = 0usize;
    let mut prev_non_ws: Option<u8> = None;
    let mut prev_prev_non_ws: Option<u8> = None;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte == b'"' {
            let Some(end) = template_string_end(expr, index + 1) else {
                break;
            };
            check_template_references(
                context,
                &expr[index + 1..end - 1],
                schemas,
                self_schema,
                errors,
            );
            prev_prev_non_ws = prev_non_ws;
            prev_non_ws = Some(b'"');
            index = end;
            continue;
        }
        if is_ident_start(byte) {
            let preceded_by_dot = prev_non_ws == Some(b'.');
            let preceded_by_double_colon =
                prev_non_ws == Some(b':') && prev_prev_non_ws == Some(b':');
            let mut segments = Vec::new();
            let mut nested_indices = Vec::new();
            let end = parse_traversal(expr, index, &mut segments, &mut |inner| {
                nested_indices.push(inner);
            });
            for inner in nested_indices {
                check_expression_references(context, inner, schemas, self_schema, errors);
            }
            if !preceded_by_dot && !preceded_by_double_colon && !segments.is_empty() {
                check_reference_segments(context, &segments, schemas, self_schema, false, errors);
            }
            prev_prev_non_ws = prev_non_ws;
            prev_non_ws = Some(bytes[end - 1]);
            index = end;
            continue;
        }
        if !byte.is_ascii_whitespace() {
            prev_prev_non_ws = prev_non_ws;
            prev_non_ws = Some(byte);
        }
        index += 1;
    }
}

fn parse_traversal<'a>(
    expr: &'a str,
    start: usize,
    segments: &mut Vec<&'a str>,
    on_index: &mut impl FnMut(&'a str),
) -> usize {
    let bytes = expr.as_bytes();
    let mut index = scan_ident(bytes, start);
    segments.push(&expr[start..index]);
    loop {
        if index < bytes.len() && bytes[index] == b'[' {
            if let Some(close) = matching_bracket(expr, index) {
                on_index(&expr[index + 1..close]);
                index = close + 1;
                continue;
            }
            break;
        }
        if index + 1 < bytes.len() && bytes[index] == b'.' && is_ident_start(bytes[index + 1]) {
            let seg_start = index + 1;
            index = scan_ident(bytes, seg_start);
            segments.push(&expr[seg_start..index]);
            continue;
        }
        break;
    }
    index
}

fn scan_ident(bytes: &[u8], start: usize) -> usize {
    let mut index = start + 1;
    while index < bytes.len() && is_ident_continue(bytes[index]) {
        index += 1;
    }
    index
}

fn is_ident_start(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || byte == b'_'
}

fn is_ident_continue(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-')
}

fn matching_bracket(expr: &str, open: usize) -> Option<usize> {
    let bytes = expr.as_bytes();
    let mut depth = 1usize;
    let mut index = open + 1;
    while index < bytes.len() {
        match bytes[index] {
            b'"' => {
                index = template_string_end(expr, index + 1)?;
                continue;
            }
            b'[' => depth += 1,
            b']' => {
                depth -= 1;
                if depth == 0 {
                    return Some(index);
                }
            }
            _ => {}
        }
        index += 1;
    }
    None
}

fn check_address_reference(
    context: &str,
    entry: &str,
    schemas: &ProviderSchemas,
    self_schema: Option<&BlockSchema>,
    allow_attribute: bool,
    errors: &mut Vec<String>,
) {
    let trimmed = entry.trim();
    if trimmed.is_empty() || !is_ident_start(trimmed.as_bytes()[0]) {
        return;
    }
    let mut segments = Vec::new();
    let mut nested_indices = Vec::new();
    let _ = parse_traversal(trimmed, 0, &mut segments, &mut |inner| {
        nested_indices.push(inner);
    });
    for inner in nested_indices {
        check_expression_references(context, inner, schemas, self_schema, errors);
    }
    check_reference_segments(
        context,
        &segments,
        schemas,
        self_schema,
        !allow_attribute,
        errors,
    );
    if allow_attribute && segments.len() == 2 {
        check_resource_kind_exists(context, segments[0], schemas, errors);
    }
}

fn check_reference_segments(
    context: &str,
    segments: &[&str],
    schemas: &ProviderSchemas,
    self_schema: Option<&BlockSchema>,
    address_only: bool,
    errors: &mut Vec<String>,
) {
    match segments[0] {
        "data" if segments.len() >= 3 => {
            let kind = segments[1];
            if is_external_kind(kind) {
                return;
            }
            let Some(schema) = schemas.data_sources.get(kind) else {
                errors.push(format!(
                    "{context}: referenced data source `data.{kind}` is not declared in any provider schema snapshot"
                ));
                return;
            };
            if segments.len() >= 4 {
                let ref_desc = segments.join(".");
                check_referenced_path(context, &ref_desc, schema, &segments[3..], errors);
            }
        }
        "self" if segments.len() >= 2 => {
            if let Some(schema) = self_schema {
                let ref_desc = segments.join(".");
                check_referenced_path(context, &ref_desc, schema, &segments[1..], errors);
            }
        }
        kind if RESERVED_REFERENCE_ROOTS.contains(&kind) => {}
        kind if address_only && segments.len() >= 2 => {
            check_resource_kind_exists(context, kind, schemas, errors);
        }
        kind if segments.len() >= 3 => {
            if BUILTIN_RESOURCES.contains(&kind) || is_external_kind(kind) {
                return;
            }
            if let Some(schema) = schemas.resources.get(kind) {
                let ref_desc = segments.join(".");
                check_referenced_path(context, &ref_desc, schema, &segments[2..], errors);
            } else if is_known_or_unmapped_provider_kind(kind, schemas) {
                errors.push(format!(
                    "{context}: referenced resource `{kind}` is not declared in any provider schema snapshot"
                ));
            }
        }
        _ => {}
    }
}

fn check_resource_kind_exists(
    context: &str,
    kind: &str,
    schemas: &ProviderSchemas,
    errors: &mut Vec<String>,
) {
    if BUILTIN_RESOURCES.contains(&kind)
        || is_external_kind(kind)
        || RESERVED_REFERENCE_ROOTS.contains(&kind)
    {
        return;
    }
    if !schemas.resources.contains_key(kind) && is_known_or_unmapped_provider_kind(kind, schemas) {
        errors.push(format!(
            "{context}: referenced resource `{kind}` is not declared in any provider schema snapshot"
        ));
    }
}

fn is_known_or_unmapped_provider_kind(kind: &str, schemas: &ProviderSchemas) -> bool {
    kind.split_once('_')
        .is_some_and(|(prefix, _)| schemas.known_providers.contains(prefix) || prefix == "nemoclaw")
}

fn check_referenced_path(
    context: &str,
    ref_desc: &str,
    schema: &BlockSchema,
    path: &[&str],
    errors: &mut Vec<String>,
) {
    let field = path[0];
    if let Some(attr) = schema.attributes.get(field) {
        if path.len() > 1 {
            check_referenced_attr_path(context, ref_desc, &attr.attr_type, &path[1..], errors);
        }
    } else if let Some(nested) = schema.blocks.get(field) {
        if path.len() > 1 {
            check_referenced_path(context, ref_desc, &nested.block, &path[1..], errors);
        }
    } else {
        errors.push(format!(
            "{context}: referenced attribute `{ref_desc}` (`{field}`) is not declared in provider schema"
        ));
    }
}

fn check_referenced_attr_path(
    context: &str,
    ref_desc: &str,
    attr_type: &AttrType,
    path: &[&str],
    errors: &mut Vec<String>,
) {
    match attr_type {
        AttrType::Object(fields) => {
            let field = path[0];
            let Some(field_type) = fields.get(field) else {
                errors.push(format!(
                    "{context}: referenced object field `{ref_desc}` (`{field}`) is not declared in provider schema"
                ));
                return;
            };
            if path.len() > 1 {
                check_referenced_attr_path(context, ref_desc, field_type, &path[1..], errors);
            }
        }
        AttrType::Nested(_, block) => {
            check_referenced_path(context, ref_desc, block, path, errors);
        }
        AttrType::List(inner) | AttrType::Set(inner) => {
            check_referenced_attr_path(context, ref_desc, inner, path, errors);
        }
        AttrType::Map(_) | AttrType::Any => {}
        AttrType::String | AttrType::Number | AttrType::Bool | AttrType::Tuple(_) => {
            errors.push(format!(
                "{context}: referenced field `{ref_desc}` (`{}`) traverses non-object attribute",
                path[0]
            ));
        }
    }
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

    // Cover optional OpenShell resource attributes (managed APF policy
    // authority on sandbox and API resources, sandbox compute limits,
    // path-templated API auth, gateway mTLS + bearer credentials, and
    // web-search integrations) in case no checked-in example combines them.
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
    managed_apf["spec"]["sandboxes"]["assistant"]["gpus"] = json!(1);
    managed_apf["spec"]["sandboxes"]["assistant"]["cpu"] = json!("2");
    managed_apf["spec"]["sandboxes"]["assistant"]["memory"] = json!("4Gi");
    managed_apf["spec"]["sandboxes"]["assistant"]["integrations"] = json!({
        "telegram": {
            "kind": "api",
            "endpoints": ["https://api.telegram.org"],
            "credential": {"env": "TELEGRAM_BOT_TOKEN"},
            "sandboxEnv": "TELEGRAM_BOT_TOKEN",
            "authStyle": "path",
            "pathTemplate": "/bot{credential}"
        }
    });
    managed_apf["spec"]["sandboxes"]["assistant"]["agent"]["integrationRefs"] = json!(["telegram"]);
    let managed_apf_doc = Document::parse(managed_apf.to_string().as_bytes()).unwrap();
    let managed_apf_graph = compile(&managed_apf_doc, &generations, "0.1.0").unwrap();
    let sandbox_body = &managed_apf_graph["resource"]["openshell_sandbox"]["assistant"];
    for attr in ["gpu_count", "cpu", "memory", "policy_authority"] {
        assert!(
            sandbox_body.get(attr).is_some(),
            "synthetic-managed-apf must exercise openshell_sandbox.{attr}"
        );
    }
    let api_bodies = managed_apf_graph["resource"]["openshell_api"]
        .as_object()
        .expect("synthetic-managed-apf must compile an openshell_api resource");
    for attr in ["path_template", "policy_authority"] {
        assert!(
            api_bodies.values().any(|body| body.get(attr).is_some()),
            "synthetic-managed-apf must exercise openshell_api.{attr}"
        );
    }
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

    // Cover optional Podman gateway attributes (`image_pull_policy` on both
    // storage and gateway, plus `gateway_config`).
    let mut managed_podman: Value = serde_saphyr::from_str(include_str!(
        "../../../examples/platforms/podman/managed-podman.yaml"
    ))
    .unwrap();
    managed_podman["spec"]["gateway"]["target"]["podman"]["imagePullPolicy"] =
        json!("IfNotPresent");
    managed_podman["spec"]["gateway"]["config"] = json!({
        "openshell.gateway": {"log_level": "debug"}
    });
    let managed_podman_doc = Document::parse(managed_podman.to_string().as_bytes()).unwrap();
    let managed_podman_runtime =
        compile_runtime(&managed_podman_doc, &generations, "0.1.0").unwrap();
    for attr in ["image_pull_policy", "gateway_config"] {
        assert!(
            managed_podman_runtime["resource"]["openshell_podman_gateway"]["runtime"]
                .get(attr)
                .is_some(),
            "synthetic-managed-podman must exercise openshell_podman_gateway.{attr}"
        );
    }
    assert!(
        managed_podman_runtime["resource"]["openshell_gateway_storage"]["runtime"]
            .get("image_pull_policy")
            .is_some(),
        "synthetic-managed-podman must exercise openshell_gateway_storage.image_pull_policy"
    );
    check_document(
        &schemas,
        "synthetic-managed-podman",
        &managed_podman_doc,
        &generations,
        &mut failures,
    );

    // Cover optional Kubernetes `environment` across storage, auth, and gateway.
    let mut managed_k8s: Value = serde_saphyr::from_str(include_str!(
        "../../../examples/platforms/kubernetes/managed-development.yaml"
    ))
    .unwrap();
    managed_k8s["spec"]["gateway"]["target"]["kubernetes"]["environment"] = json!(["AWS_PROFILE"]);
    let managed_k8s_doc = Document::parse(managed_k8s.to_string().as_bytes()).unwrap();
    let managed_k8s_runtime = compile_runtime(&managed_k8s_doc, &generations, "0.1.0").unwrap();
    for kind in [
        "openshell_kubernetes_storage",
        "openshell_kubernetes_auth",
        "openshell_kubernetes_gateway",
    ] {
        assert!(
            managed_k8s_runtime["resource"][kind]["runtime"]
                .get("environment")
                .is_some(),
            "synthetic-managed-k8s-env must exercise {kind}.environment"
        );
    }
    check_document(
        &schemas,
        "synthetic-managed-k8s-env",
        &managed_k8s_doc,
        &generations,
        &mut failures,
    );

    // Cover optional `host_container_health.runtime_status`.
    let mut container_runtime_status: Value = serde_saphyr::from_str(include_str!(
        "../../../examples/features/application-container.yaml"
    ))
    .unwrap();
    container_runtime_status["spec"]["services"]["application"]["readiness"] = json!({
        "runtimeStatus": "/ready",
        "timeoutSeconds": 120
    });
    let container_runtime_status_doc =
        Document::parse(container_runtime_status.to_string().as_bytes()).unwrap();
    let container_runtime_graph =
        compile(&container_runtime_status_doc, &generations, "0.1.0").unwrap();
    assert!(
        container_runtime_graph["data"]["host_container_health"]
            .as_object()
            .is_some_and(|instances| instances
                .values()
                .any(|body| body.get("runtime_status").is_some())),
        "synthetic-container-runtime-status must exercise host_container_health.runtime_status"
    );
    check_document(
        &schemas,
        "synthetic-container-runtime-status",
        &container_runtime_status_doc,
        &generations,
        &mut failures,
    );

    // Cover optional `gpu_count` on each container-based inference runtime data source.
    for (label, source, service_name, data_source) in [
        (
            "synthetic-vllm-gpu-devices",
            include_str!("fixtures/config/spark.yaml"),
            "qwen",
            "vllm_runtime",
        ),
        (
            "synthetic-ollama-gpu-devices",
            include_str!("fixtures/config/managed-ollama.yaml"),
            "ollama-server",
            "ollama_runtime",
        ),
        (
            "synthetic-nim-gpu-devices",
            include_str!("../../nemoclaw-e2e/cases/docker-openclaw-nim.yaml"),
            "local-nim",
            "vllm_nim_runtime",
        ),
        (
            "synthetic-llama-cpp-gpu-devices",
            include_str!("../../nemoclaw-e2e/cases/docker-openclaw-llama-cpp.yaml"),
            "qwen",
            "vllm_llama_cpp_runtime",
        ),
    ] {
        let mut config: Value = serde_saphyr::from_str(source).unwrap();
        config["spec"]["services"][service_name]["container"] = json!({"gpuDevices": ["0"]});
        let doc = Document::parse(config.to_string().as_bytes()).unwrap();
        let runtime_graph = compile_runtime(&doc, &generations, "0.1.0").unwrap();
        assert!(
            runtime_graph["data"][data_source]
                .as_object()
                .is_some_and(|instances| instances
                    .values()
                    .any(|body| body.get("gpu_count").is_some())),
            "{label} must exercise data.{data_source}.gpu_count"
        );
        check_document(&schemas, label, &doc, &generations, &mut failures);
    }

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
                },
                "interpolated": {
                    "only": "${local.block}"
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
        "openshell_single_block_fixture.interpolated.only",
        "resource.nemoclaw_unmapped",
        "data.nemoclaw_unmapped_data",
    ] {
        assert!(
            errors.iter().any(|error| error.contains(needle)),
            "expected error for `{needle}`, got: {errors:?}"
        );
    }
}

#[test]
fn renamed_computed_attribute_referenced_in_templates_lifecycle_or_output_fails_check() {
    let mut schemas = load_provider_schemas();
    let gateway = schemas.data_sources.get_mut("openshell_gateway").unwrap();
    for attr in ["compatible", "observation_json"] {
        let schema = gateway.attributes.remove(attr).unwrap();
        gateway.attributes.insert(format!("renamed_{attr}"), schema);
    }
    let harnesses = schemas.data_sources.get_mut("fabric_harnesses").unwrap();
    let launch_json = harnesses.attributes.remove("launch_json").unwrap();
    harnesses
        .attributes
        .insert("renamed_launch_json".into(), launch_json);
    let inference = schemas.resources.get_mut("openshell_inference").unwrap();
    let digest = inference.attributes.remove("credential_digest").unwrap();
    inference
        .attributes
        .insert("renamed_credential_digest".into(), digest);
    let storage = schemas
        .resources
        .get_mut("openshell_gateway_storage")
        .unwrap();
    let data_path = storage.attributes.remove("data_path").unwrap();
    storage
        .attributes
        .insert("renamed_data_path".into(), data_path);

    let document = Document::parse(
        include_bytes!("../../../examples/platforms/docker/ollama/dgx-spark/managed-hermes.yaml")
            .as_slice(),
    )
    .unwrap();
    let graph = compile(&document, &all_generations(), "0.1.0").unwrap();
    let errors = check_graph(&schemas, &graph);

    for (context, attr) in [
        ("lifecycle.postcondition", "compatible"),
        ("lifecycle.precondition", "compatible"),
        ("output.discovery", "observation_json"),
        ("openshell_sandbox", "launch_json"),
        ("docker_container", "data_path"),
    ] {
        assert!(
            errors
                .iter()
                .any(|error| error.contains(context) && error.contains(attr)),
            "expected error for `{context}` referencing `{attr}`, got: {errors:?}"
        );
    }

    // Also verify lifecycle.replace_triggered_by catches renamed computed attributes.
    let mut with_key: Value = serde_saphyr::from_str(include_str!(
        "../../../examples/agents/fabric-openclaw.yaml"
    ))
    .unwrap();
    with_key["spec"]["inferenceProviders"]["local"]["credential"] =
        json!({"env": "OPENAI_API_KEY"});
    let with_key_doc = Document::parse(with_key.to_string().as_bytes()).unwrap();
    let with_key_graph = compile(&with_key_doc, &all_generations(), "0.1.0").unwrap();
    let key_errors = check_graph(&schemas, &with_key_graph);
    assert!(
        key_errors
            .iter()
            .any(|error| error.contains("replace_triggered_by")
                && error.contains("credential_digest")),
        "expected error for replace_triggered_by referencing credential_digest, got: {key_errors:?}"
    );
}

#[test]
fn snapshot_parser_rejects_duplicate_attributes_and_blocks() {
    let duplicate_attr = "\
provider test (version 0)
resource test_widget (version 0)
  name: string, required
  name: string, optional
";
    let mut schemas = ProviderSchemas::default();
    assert!(
        parse_snapshot(duplicate_attr, &mut schemas).is_err(),
        "duplicate attribute in snapshot must fail parsing"
    );

    let duplicate_block = "\
provider test (version 0)
resource test_widget (version 0)
  block spec: single
    name: string, required
  block spec: single
    name: string, required
";
    let mut schemas = ProviderSchemas::default();
    assert!(
        parse_snapshot(duplicate_block, &mut schemas).is_err(),
        "duplicate nested block in snapshot must fail parsing"
    );

    assert!(
        parse_type("object({a=string, a=number})").is_err(),
        "duplicate object field in attribute type must fail parsing"
    );
}

#[test]
fn lifecycle_ignore_changes_handles_edge_cases_and_array_form() {
    let schemas = load_provider_schemas();
    let graph = json!({
        "resource": {
            "openshell_workspace": {
                "edge": {
                    "gateway": "${data.openshell_gateway.current.ref}",
                    "name": "ws",
                    "owner": "owner",
                    "generation": "gen",
                    "lifecycle": [{
                        "ignore_changes": [
                            "",
                            "é",
                            " all",
                            "nonexistent_attr",
                            "name[data.openshell_gateway.current.bad_idx]"
                        ]
                    }]
                }
            }
        }
    });
    let errors = check_graph(&schemas, &graph);
    assert!(
        errors
            .iter()
            .any(|error| error.contains("ignore_changes[3]") && error.contains("nonexistent_attr")),
        "expected error for nonexistent_attr in ignore_changes, got: {errors:?}"
    );
    assert!(
        errors
            .iter()
            .any(|error| error.contains("ignore_changes[4]") && error.contains("bad_idx")),
        "expected error for bad_idx inside ignore_changes index, got: {errors:?}"
    );
    assert_eq!(
        errors.len(),
        2,
        "expected only nonexistent_attr and bad_idx errors, got: {errors:?}"
    );
}

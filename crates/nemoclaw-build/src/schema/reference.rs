// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write,
};

type Paths = BTreeMap<String, BTreeSet<String>>;

pub fn render_reference(schema: &Value) -> Result<String, String> {
    let mut paths = Paths::new();
    collect_paths(schema, schema, "", &mut paths, &mut BTreeSet::new())?;
    let mut output = String::from(concat!(
        "<!-- SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved. -->\n",
        "<!-- SPDX-License-Identifier: Apache-2.0 -->\n\n",
        "# YAML Configuration Reference\n\n",
        "<!-- Generated from the SDK schema. Edit Rust field descriptions and constraints, then run cargo run --locked -p nemoclaw-build -- schema. -->\n\n",
        "This reference and the [JSON Schema](../../schemas/nemoclaw-v1alpha1.schema.json) describe authored YAML for this source revision.\n",
        "The schema accepts apiVersion `nemoclaw.nvidia.com/v1alpha1` and `nemoclaw.nvidia.com/v1alpha2`, which adds an agent's `definitionFile`; the [last section](#agent-definition-file) describes the file it names.\n",
        "See [schema maintenance](../../internal-docs/contributing/configuration-schema.md) for generation and validation commands.\n\n",
        "Types are grouped by the part of the deployment they configure and listed by name within each group.\n",
        "Paths use `[]` for an array element and `{key}` for a map entry.\n",
        "Required fields must appear when their containing object is present; conditional requirements are stated in the table or description.\n",
        "An optional object can contain required fields if you choose to declare it.\n",
        "Omit optional deployment fields instead of assigning `null`; nested Fabric settings and configuration follow the selected owner schema.\n",
        "Defaults describe SDK normalization or backend behavior; JSON Schema validation does not insert values.\n",
        "Empty or zero selects a default only where stated.\n\n",
        "## Validation Beyond the Schema\n\n"
    ));
    for check in schema["x-nemoclaw-parser-checks"]
        .as_array()
        .ok_or("schema lacks parser-check descriptions")?
    {
        writeln!(
            output,
            "- {}",
            check.as_str().ok_or("invalid parser-check description")?
        )
        .unwrap();
    }
    output.push('\n');
    let root = ["document root".to_owned()].into_iter().collect();
    let mut groups = BTreeMap::<Concern, Vec<(&str, &Value, &BTreeSet<String>)>>::new();
    groups
        .entry(Concern::Document)
        .or_default()
        .push(("Document", schema, &root));
    for (name, definition) in schema["$defs"]
        .as_object()
        .ok_or("schema lacks definitions")?
    {
        let paths = paths
            .get(name)
            .ok_or_else(|| format!("unreachable schema definition: {name}"))?;
        groups
            .entry(concern(paths)?)
            .or_default()
            .push((name, definition, paths));
    }
    for (concern, types) in groups {
        writeln!(
            output,
            "## {}\n\n{}\n",
            concern.heading(),
            concern.summary()
        )
        .unwrap();
        if !concern.fields().is_empty() {
            let fields = concern
                .fields()
                .iter()
                .map(|field| format!("`{field}`"))
                .collect::<Vec<_>>()
                .join(", ");
            writeln!(
                output,
                "Reached through these fields of `spec` or a sandbox: {fields}.\n"
            )
            .unwrap();
        }
        for (name, definition, paths) in types {
            section(&mut output, name, definition, paths)?;
        }
    }
    output.truncate(output.trim_end().len());
    output.push('\n');
    Ok(output)
}

/// The reference section for the `NemoClawAgent` file an agent's
/// `definitionFile` names, from the file's JSON Schema: the document, then
/// each type it uses by name.
pub fn render_agent_reference(schema: &Value) -> Result<String, String> {
    let mut paths = Paths::new();
    collect_paths(schema, schema, "", &mut paths, &mut BTreeSet::new())?;
    let mut output = String::from(concat!(
        "## Agent Definition File\n\n",
        "A `NemoClawAgent` file holds one agent's instructions, tools, skills, MCP servers, and workflow, which the agent's `definitionFile` names.\n",
        "The [agent definition JSON Schema](../../schemas/nemoclaw-agent-v1alpha2.schema.json) describes it, and paths in this section are within the file.\n\n",
    ));
    let root = ["document root".to_owned()].into_iter().collect();
    section(&mut output, "NemoClawAgent", schema, &root)?;
    for (name, definition) in schema["$defs"].as_object().into_iter().flatten() {
        let paths = paths
            .get(name)
            .ok_or_else(|| format!("unreachable agent definition type: {name}"))?;
        section(&mut output, name, definition, paths)?;
    }
    output.truncate(output.trim_end().len());
    output.push('\n');
    Ok(output)
}

/// The part of a deployment a type configures, which groups its reference section.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Concern {
    Document,
    Infrastructure,
    Agent,
    Runtime,
    Shared,
}

impl Concern {
    /// The fields under `spec` or under a sandbox whose types belong here.
    fn fields(self) -> &'static [&'static str] {
        match self {
            Self::Infrastructure => &["gateway", "services", "registries", "inferenceProviders"],
            Self::Agent => &[
                "agent",
                "inferences",
                "integrations",
                "policies",
                "grants",
                "network",
            ],
            Self::Runtime => &["harnesses", "harness", "image", "serviceExposures"],
            Self::Document | Self::Shared => &[],
        }
    }

    fn heading(self) -> &'static str {
        match self {
            Self::Document => "Document Structure",
            Self::Infrastructure => "Infrastructure Inputs",
            Self::Agent => "Agent Definition",
            Self::Runtime => "Runtime Settings",
            Self::Shared => "Shared Types",
        }
    }

    fn summary(self) -> &'static str {
        match self {
            Self::Document => {
                "The document, its metadata and spec, and each sandbox, which combines settings from the three groups below."
            }
            Self::Infrastructure => {
                "The gateway, managed services, image registries, and inference providers a deployment uses."
            }
            Self::Agent => {
                "Each agent with its inference choices and integrations, and the network policy and grants that apply to its sandbox."
            }
            Self::Runtime => {
                "How each sandbox runs its agent: the Fabric harness, the agent image, and the sandbox services the gateway exposes."
            }
            Self::Shared => "Types used by fields in more than one of the groups above.",
        }
    }
}

/// The group of a type reached at `path`, decided by the path's first field
/// under `spec` or under a sandbox; the document, `spec`, and each sandbox
/// themselves are its structure.
fn path_concern(path: &str) -> Result<Concern, String> {
    let mut fields = path.split('.').map(|field| field.trim_end_matches("[]"));
    if fields.next() != Some("spec") {
        return Ok(Concern::Document);
    }
    let mut field = fields.next();
    if field == Some("sandboxes") {
        field = fields.nth(1);
    }
    let Some(field) = field else {
        return Ok(Concern::Document);
    };
    [Concern::Infrastructure, Concern::Agent, Concern::Runtime]
        .into_iter()
        .find(|concern| concern.fields().contains(&field))
        .ok_or_else(|| {
            format!("{path} is reached through {field}, which belongs to no reference group; add it to Concern::fields")
        })
}

/// A type reached from more than one group is listed once, under shared types.
fn concern(paths: &BTreeSet<String>) -> Result<Concern, String> {
    let mut concerns = paths
        .iter()
        .map(|path| path_concern(path))
        .collect::<Result<BTreeSet<_>, _>>()?;
    Ok(match concerns.pop_first() {
        Some(only) if concerns.is_empty() => only,
        _ => Concern::Shared,
    })
}

fn description<'a>(schema: &'a Value, path: &str) -> Result<&'a str, String> {
    schema["description"]
        .as_str()
        .filter(|text| !text.trim().is_empty())
        .ok_or_else(|| format!("{path} lacks a public description; add a Rust doc comment"))
}

fn section(
    output: &mut String,
    name: &str,
    schema: &Value,
    paths: &BTreeSet<String>,
) -> Result<(), String> {
    writeln!(output, "### {name}\n").unwrap();
    writeln!(output, "{}\n", description(schema, name)?).unwrap();
    writeln!(output, "Guide: {}.\n", guide(name)).unwrap();
    output.push_str("Paths:\n\n");
    for path in paths {
        writeln!(output, "- `{path}`").unwrap();
    }
    if schema.get("properties").is_none() {
        writeln!(output, "\nAccepted input: {}.\n", input_type(schema)).unwrap();
        let choices = constraints(schema);
        if !choices.is_empty() {
            writeln!(output, "Constraints: {choices}.\n").unwrap();
        }
        for key in ["anyOf", "oneOf"] {
            if let Some(variants) = schema[key].as_array() {
                for (index, variant) in variants.iter().enumerate() {
                    if variant.get("properties").is_some() {
                        writeln!(
                            output,
                            "#### Alternative {}\n\n{}\n",
                            index + 1,
                            description(variant, name)?
                        )
                        .unwrap();
                        fields(output, name, variant)?;
                    }
                }
            }
        }
        return Ok(());
    }
    fields(output, name, schema)
}

fn fields(output: &mut String, name: &str, schema: &Value) -> Result<(), String> {
    output.push_str("\n| Field | Input type | Required | Default | Description and constraints |\n|---|---|---|---|---|\n");
    let required = schema["required"].as_array();
    for (field, property) in schema["properties"]
        .as_object()
        .ok_or_else(|| format!("{name} lacks properties"))?
    {
        let mut detail = description(property, &format!("{name}.{field}"))?.to_owned();
        let constraints = constraints(property);
        if !constraints.is_empty() {
            write!(detail, " Constraints: {constraints}.").unwrap();
        }
        if let Some(rule) = property["x-nemoclaw-default-rule"].as_str() {
            write!(detail, " {rule}").unwrap();
        }
        let presence = property["x-nemoclaw-required"].as_str().unwrap_or_else(|| {
            if required.is_some_and(|fields| fields.iter().any(|v| v == field)) {
                "Yes"
            } else {
                "No"
            }
        });
        let default = property
            .get("default")
            .map(|v| format!("`{v}`"))
            .unwrap_or_else(|| "—".into());
        writeln!(
            output,
            "| `{field}` | {} | {} | {} | {} |",
            cell(&input_type(property)),
            cell(presence),
            cell(&default),
            cell(&detail)
        )
        .unwrap();
    }
    output.push('\n');
    conditional_fields(output, schema);
    Ok(())
}

// Presence-conditioned scalar bounds live on the containing object, not on its
// individual properties. Render these beside the field table from the same rules.
fn conditional_fields(output: &mut String, schema: &Value) {
    fn properties(schema: &Value) -> Option<String> {
        let object = schema.as_object()?;
        if object.len() != 1 {
            return None;
        }
        let properties = object.get("properties")?.as_object()?;
        let mut fields = Vec::new();
        for (name, rule) in properties {
            let rule = constraints(rule);
            if rule.is_empty() {
                return None;
            }
            fields.push(format!("`{name}`: {rule}"));
        }
        Some(fields.join("; "))
    }
    for rule in schema["allOf"].as_array().into_iter().flatten() {
        let Some(condition) = rule["if"]
            .as_object()
            .filter(|condition| condition.len() == 1)
        else {
            continue;
        };
        let Some(required) = condition.get("required").and_then(Value::as_array) else {
            continue;
        };
        let Some(fields) = required
            .iter()
            .map(Value::as_str)
            .collect::<Option<Vec<_>>>()
        else {
            continue;
        };
        if fields.is_empty() {
            continue;
        }
        let Some(then) = properties(&rule["then"]) else {
            continue;
        };
        let otherwise = if rule.get("else").is_some() {
            let Some(otherwise) = properties(&rule["else"]) else {
                continue;
            };
            format!(" Otherwise: {otherwise}.")
        } else {
            String::new()
        };
        let names = fields
            .iter()
            .map(|name| format!("`{name}`"))
            .collect::<Vec<_>>()
            .join(" and ");
        let presence = if fields.len() == 1 {
            "is present"
        } else {
            "are present"
        };
        writeln!(output, "When {names} {presence}: {then}.{otherwise}\n").unwrap();
    }
}

fn guide(name: &str) -> &'static str {
    match name {
        "Management" | "ExternalManagement" | "ManagedManagement" | "ManagedResource"
        | "NetworkReference" | "ExternalNetwork" => {
            "[Resource ownership](../build-deploy/usage.md#resource-ownership)"
        }
        "Network" | "ExplicitPolicy" | "ExplicitPolicySelection" => {
            "[Sandbox policy](../security/sandbox-network.md)"
        }
        "PolicyAuthority" | "ApfPolicyAuthority" | "InterceptorTls" => {
            "[Letting APF author sandbox policy](../build-deploy/usage.md#letting-apf-author-sandbox-policy)"
        }
        name if name.starts_with("Policy") => "[Sandbox policy](../security/sandbox-network.md)",
        "InlineRecipe" | "Compatibility" | "Tool" | "Resources" | "Settings" | "Compilation"
        | "Reuse" | "Manifest" | "File" => "[Inline model recipes](../agents-inference/recipes.md)",
        "ServicePlacement" | "ServicePublication" => {
            "[SSH model service](../agents-inference/remote-service.md)"
        }
        "Service" | "Model" | "Serving" | "Memory" | "ServiceHardware" | "ServiceIpc"
        | "DedicatedHardware" | "HardwareProfile" => {
            "[Managed models](../agents-inference/models.md)"
        }
        "ServiceContainer" | "ServiceUpdatePolicy" => {
            "[Container limits and update policy](../agents-inference/inference.md#setting-container-limits-and-update-policy)"
        }
        "OllamaModel" | "OllamaServing" | "OllamaMemory" => {
            "[Managed Ollama](../agents-inference/inference.md#running-managed-ollama)"
        }
        "ExternalOllama" | "ExternalOllamaModel" => {
            "[External Ollama through a managed proxy](../agents-inference/inference.md#using-external-ollama-through-a-managed-proxy)"
        }
        "ServiceAuthentication" => {
            "[Managed vLLM authentication](../agents-inference/inference.md#authenticating-a-managed-vllm-service)"
        }
        "InferenceProvider"
        | "InlineInferenceProvider"
        | "Inference"
        | "Route"
        | "Overrides"
        | "InferenceApi"
        | "ReasoningEffort"
        | "AgentAuth"
        | "AuthMethod" => "[Inference configuration](../agents-inference/inference.md)",
        "Integration" | "WebSearch" | "SearchProvider" | "Agent" | "AgentObservability"
        | "OtlpTracing" | "RelayTracing" | "AllowedTool" | "ToolDisclosure" => {
            "[Agent runtimes](../agents-inference/agents.md)"
        }
        "DefinitionFile" | "NemoClawAgent" | "AgentSections" => {
            "[Agent definition files](../agents-inference/agents.md#keeping-an-agent-definition-in-its-own-file)"
        }
        "ServiceExposure" | "AuthorizationMode" => {
            "[Agent interfaces](../agents-inference/interfaces.md#exposing-a-service-through-the-gateway)"
        }
        "ImagePullPolicy" => {
            "[Container image downloads](../build-deploy/usage.md#control-container-image-downloads)"
        }
        _ => {
            "[Configuration and credentials](../build-deploy/usage.md#configuration-and-credentials)"
        }
    }
}

fn input_type(schema: &Value) -> String {
    if let Some(name) = schema["$ref"]
        .as_str()
        .and_then(|reference| reference.strip_prefix("#/$defs/"))
    {
        return format!("[{name}](#{})", name.to_lowercase());
    }
    if schema["type"] == "array" {
        return format!("array of {}", input_type(&schema["items"]));
    }
    if schema["type"] == "object" && schema["additionalProperties"].is_object() {
        return format!("map of {}", input_type(&schema["additionalProperties"]));
    }
    if let Some(kind) = schema["type"].as_str() {
        return kind.into();
    }
    for key in ["anyOf", "oneOf"] {
        if let Some(variants) = schema[key].as_array() {
            let mut types = Vec::new();
            for variant in variants {
                let kind = input_type(variant);
                if !types.contains(&kind) {
                    types.push(kind);
                }
            }
            return types.join(" or ");
        }
    }
    schema["type"]
        .as_str()
        .unwrap_or("any JSON value")
        .to_owned()
}

/// Whether a bound only restates the range of a 64-bit integer type, which no
/// reader needs. A narrower type's limit can be a real bound, such as a port's
/// 65535, and an unsigned type's minimum of 0 says that negatives are rejected.
fn type_bound(schema: &Value, key: &str, value: &Value) -> bool {
    let Some((low, high)) = schema["format"]
        .as_str()
        .filter(|format| ["int64", "uint64", "int", "uint"].contains(format))
        .and_then(nemoclaw_sdk::config::schema::integer_range)
    else {
        return false;
    };
    let value = value
        .as_i64()
        .map(i128::from)
        .or_else(|| value.as_u64().map(i128::from));
    match key {
        "maximum" => value == Some(high),
        "minimum" => low != 0 && value == Some(low),
        _ => false,
    }
}

fn constraints(schema: &Value) -> String {
    let mut parts = Vec::new();
    if let Some(value) = schema.get("const") {
        parts.push(format!("`{value}`"));
    }
    if let Some(values) = schema["enum"].as_array() {
        parts.push(
            values
                .iter()
                .map(|v| format!("`{v}`"))
                .collect::<Vec<_>>()
                .join(" or "),
        );
    }
    if let Some(pattern) = schema["pattern"].as_str() {
        parts.push(format!("pattern `{pattern}`"));
    }
    for (key, label) in [
        ("minimum", "minimum"),
        ("maximum", "maximum"),
        ("minLength", "minimum characters"),
        ("maxLength", "maximum characters"),
        ("minItems", "minimum items"),
        ("maxItems", "maximum items"),
        ("minProperties", "minimum entries"),
        ("maxProperties", "maximum entries"),
    ] {
        if let Some(value) = schema.get(key)
            && !type_bound(schema, key, value)
        {
            parts.push(format!("{label} {value}"));
        }
    }
    for key in ["anyOf", "oneOf"] {
        if let Some(variants) = schema[key].as_array() {
            parts.push(
                variants
                    .iter()
                    .map(constraints)
                    .filter(|part| !part.is_empty())
                    .collect::<Vec<_>>()
                    .join(" or "),
            );
        }
    }
    if let Some(names) = schema.get("propertyNames") {
        parts.push(format!("keys: {}", constraints(names)));
    }
    for (key, label) in [("items", "items"), ("additionalProperties", "values")] {
        if let Some(child) = schema.get(key) {
            let detail = constraints(child);
            if !detail.is_empty() {
                parts.push(format!("{label}: {detail}"));
            }
        }
    }
    parts.join("; ")
}

fn cell(text: &str) -> String {
    text.replace('\n', " ").replace('|', "\\|")
}

fn collect_paths(
    root: &Value,
    schema: &Value,
    path: &str,
    paths: &mut Paths,
    active: &mut BTreeSet<String>,
) -> Result<(), String> {
    if let Some(reference) = schema["$ref"].as_str() {
        let name = reference
            .strip_prefix("#/$defs/")
            .ok_or("reference requires a local definition")?;
        paths.entry(name.into()).or_default().insert(path.into());
        if !active.insert(name.into()) {
            return Err(format!("recursive reference: {name}"));
        }
        collect_paths(
            root,
            root.pointer(&reference[1..])
                .ok_or("missing schema definition")?,
            path,
            paths,
            active,
        )?;
        active.remove(name);
    }
    if let Some(properties) = schema["properties"].as_object() {
        for (field, property) in properties {
            let child = if path.is_empty() {
                field.clone()
            } else {
                format!("{path}.{field}")
            };
            collect_paths(root, property, &child, paths, active)?;
        }
    }
    if let Some(values) = schema.get("additionalProperties").filter(|v| v.is_object()) {
        collect_paths(root, values, &format!("{path}.{{key}}"), paths, active)?;
    }
    for key in ["anyOf", "oneOf"] {
        if let Some(variants) = schema[key].as_array() {
            for variant in variants {
                collect_paths(root, variant, path, paths, active)?;
            }
        }
    }
    if let Some(items) = schema.get("items") {
        collect_paths(root, items, &format!("{path}[]"), paths, active)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn schema(properties: Value, definitions: Value) -> Value {
        json!({"type":"object", "description":"Fixture configuration.",
            "properties":properties, "$defs":definitions, "x-nemoclaw-parser-checks":[]})
    }

    #[test]
    fn reference_renders_each_union_field_and_its_choices() {
        let input = schema(
            json!({"setting":{"description":"A selection.", "$ref":"#/$defs/Choice"}}),
            json!({"Choice":{"description":"Choose one form.", "oneOf":[
                {"type":"object", "description":"Boolean alternative.", "properties":{"enabled":{"type":"boolean", "description":"Enable this option."}}},
                {"type":"object", "description":"Named alternative.", "properties":{"selection_mode":{"type":"string", "description":"Select a mode.", "enum":["first-choice","second-choice"]}}}
            ]}}),
        );
        let markdown = render_reference(&input).unwrap();
        for expected in ["enabled", "selection_mode", "first-choice", "second-choice"] {
            assert!(markdown.contains(expected), "missing {expected}");
        }
    }

    /// Each type section's name with the group heading above it.
    fn groups(markdown: &str) -> BTreeMap<&str, &str> {
        let mut group = "";
        let mut sections = BTreeMap::new();
        for line in markdown.lines() {
            if let Some(heading) = line.strip_prefix("## ") {
                group = heading;
            } else if let Some(name) = line.strip_prefix("### ") {
                sections.insert(name, group);
            }
        }
        sections
    }

    fn deployment(spec: Value, definitions: Value) -> Value {
        let mut definitions = definitions;
        definitions["Spec"] = json!({"type":"object", "description":"Deployment settings.",
            "properties":spec});
        schema(
            json!({"spec":{"description":"Deployment settings.", "$ref":"#/$defs/Spec"}}),
            definitions,
        )
    }

    #[test]
    fn reference_groups_each_type_under_the_concern_of_the_fields_that_reach_it() {
        let input = deployment(
            json!({
                "gateway":{"description":"The gateway.", "$ref":"#/$defs/Gateway"},
                "inferences":{"type":"object", "description":"Named inferences.",
                    "additionalProperties":{"$ref":"#/$defs/Inference"}},
                "sandboxes":{"type":"object", "description":"Named sandboxes.",
                    "additionalProperties":{"$ref":"#/$defs/Sandbox"}}}),
            json!({
                "Gateway":{"type":"object", "description":"Gateway settings.", "properties":{
                    "token":{"description":"Gateway token.", "$ref":"#/$defs/Secret"}}},
                "Inference":{"type":"object", "description":"Inference settings.", "properties":{
                    "key":{"description":"Provider key.", "$ref":"#/$defs/Secret"}}},
                "Sandbox":{"type":"object", "description":"One sandbox.", "properties":{
                    "agent":{"description":"The agent.", "$ref":"#/$defs/Agent"},
                    "harness":{"description":"The harness.", "$ref":"#/$defs/Harness"}}},
                "Agent":{"type":"object", "description":"Agent settings.", "properties":{
                    "name":{"type":"string", "description":"Agent name."}}},
                "Harness":{"type":"string", "description":"Harness implementation."},
                "Secret":{"type":"string", "description":"A secret reference."}}),
        );
        let markdown = render_reference(&input).unwrap();
        let groups = groups(&markdown);
        let group = |name: &str| {
            *groups
                .get(name)
                .unwrap_or_else(|| panic!("no section for {name}:\n{markdown}"))
        };
        assert!(group("Gateway").contains("Infrastructure"), "{groups:?}");
        assert!(group("Inference").contains("Agent"), "{groups:?}");
        assert_eq!(group("Agent"), group("Inference"), "{groups:?}");
        assert!(group("Harness").contains("Runtime"), "{groups:?}");
        assert_eq!(group("Spec"), group("Document"), "{groups:?}");
        assert_eq!(group("Sandbox"), group("Document"), "{groups:?}");
        for single in ["Document", "Gateway", "Inference", "Harness"] {
            assert_ne!(group("Secret"), group(single), "{groups:?}");
        }
    }

    #[test]
    fn reference_rejects_a_spec_field_without_a_concern() {
        let input = deployment(
            json!({"widgets":{"description":"Widgets.", "$ref":"#/$defs/Widget"}}),
            json!({"Widget":{"type":"string", "description":"A widget."}}),
        );
        let error = render_reference(&input).unwrap_err();
        assert!(error.contains("spec.widgets"), "{error}");
    }

    #[test]
    fn reference_follows_named_values_through_arrays_and_maps() {
        let input = schema(
            json!({"rules":{"description":"Rules by name.", "type":"array", "items":{"type":"object", "additionalProperties":{"$ref":"#/$defs/Choice"}}}}),
            json!({"Choice":{"description":"A selectable value.", "type":"string", "enum":["alpha","beta"]}}),
        );
        let markdown = render_reference(&input).unwrap();
        for expected in ["rules[].{key}", "#choice", "alpha", "beta"] {
            assert!(markdown.contains(expected), "missing {expected}");
        }
    }

    #[test]
    fn reference_states_bounds_that_depend_on_another_field_being_present() {
        let input = schema(
            json!({"memory":{"description":"Memory settings.", "$ref":"#/$defs/Memory"}}),
            json!({"Memory":{"type":"object", "description":"Memory limits.",
                "properties":{
                    "utilization":{"type":"number", "description":"A share of the device."},
                    "cache":{"type":"integer", "description":"Cache size."}},
                "allOf":[{"if":{"required":["utilization"]},
                    "then":{"properties":{"cache":{"const":0}}},
                    "else":{"properties":{"cache":{"minimum":4, "maximum":12}}}}]}}),
        );
        let markdown = render_reference(&input).unwrap();
        let rule = markdown
            .lines()
            .find(|line| line.contains("`utilization`") && line.contains("`cache`"))
            .unwrap_or_else(|| panic!("no rule ties cache to utilization:\n{markdown}"));
        let (then, otherwise) = rule
            .split_once("Otherwise")
            .unwrap_or_else(|| panic!("the rule omits the bounds without utilization: {rule}"));
        assert!(then.contains('0'), "{rule}");
        assert!(
            otherwise.contains('4') && otherwise.contains("12"),
            "{rule}"
        );
    }

    #[test]
    fn equivalent_alternative_types_do_not_repeat_or_invent_constraints() {
        assert_eq!(
            input_type(
                &json!({"anyOf":[{"type":"string","minLength":1},{"type":"string","pattern":"x"}]})
            ),
            "string"
        );
        assert!(constraints(&json!({"oneOf":[{"type":"object"},{"type":"array"}]})).is_empty());
    }

    #[test]
    fn only_64_bit_type_limits_are_left_out_of_constraints() {
        assert_eq!(
            constraints(
                &json!({"type":"integer", "format":"uint64", "minimum":0, "maximum":u64::MAX})
            ),
            "minimum 0"
        );
        assert_eq!(
            constraints(
                &json!({"type":"integer", "format":"int64", "minimum":i64::MIN, "maximum":12})
            ),
            "maximum 12"
        );
        assert_eq!(
            constraints(
                &json!({"type":"integer", "format":"uint16", "minimum":1024, "maximum":u16::MAX})
            ),
            "minimum 1024; maximum 65535"
        );
    }

    #[test]
    fn reference_reflects_field_metadata_and_rejects_missing_descriptions() {
        let mut input = schema(
            json!({"amount":{"type":"integer", "description":"Original amount description.", "default":19001}}),
            json!({}),
        );
        let before = render_reference(&input).unwrap();
        assert!(before.contains("19001"));
        assert!(before.contains("Original amount description."));
        input["properties"]["amount"]["default"] = json!(19002);
        input["properties"]["amount"]["description"] = json!("Updated amount description.");
        let after = render_reference(&input).unwrap();
        assert!(after.contains("19002"));
        assert!(after.contains("Updated amount description."));
        assert!(!after.contains("Original amount description."));
        input["properties"]["amount"]
            .as_object_mut()
            .unwrap()
            .remove("description");
        assert!(render_reference(&input).unwrap_err().contains("amount"));
    }
}

// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Merge native Grype SARIF outputs into one SARIF 2.1.0 document for GitHub Code Scanning.
use super::{Assessment, Status};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const SCHEMA: &str =
    "https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json";

/// Merge per-subject native Grype SARIF documents into a single run.
///
/// GitHub Code Scanning keeps at most 5,000 results per run, so only High and
/// Critical results (`level == "error"` in Grype's native SARIF) are retained.
pub fn merge(
    assessment: &Assessment,
    subject_runs: &[(String, Value)],
    automation_id: Option<&str>,
) -> Value {
    let mut driver = json!({
        "name": "grype",
        "version": assessment.scanner.as_ref().map_or("0.121.3", |s| s.version.as_str()),
        "informationUri": "https://github.com/anchore/grype"
    });
    let mut took_driver = false;
    let mut rule_defs: BTreeMap<String, Value> = BTreeMap::new();
    let mut used_rules: BTreeSet<String> = BTreeSet::new();
    let mut results = Vec::new();

    for (sbom_asset, doc) in subject_runs {
        let Some(run) = doc["runs"].as_array().and_then(|runs| runs.first()) else {
            continue;
        };
        if !took_driver && let Some(src_driver) = run["tool"]["driver"].as_object() {
            let mut copy = src_driver.clone();
            copy.remove("rules");
            driver = Value::Object(copy);
            took_driver = true;
        }
        let mut local_rules = BTreeMap::new();
        if let Some(rules) = run["tool"]["driver"]["rules"].as_array() {
            for rule in rules {
                if let Some(id) = rule["id"].as_str() {
                    local_rules.insert(id.to_owned(), rule.clone());
                }
            }
        }
        let Some(run_results) = run["results"].as_array() else {
            continue;
        };
        for result in run_results {
            // Grype maps Critical/High -> "error", Medium -> "warning", Low/Negligible/Unknown -> "note".
            if result["level"] != "error" {
                continue;
            }
            let mut entry = result.clone();
            scope_locations(&mut entry, sbom_asset);
            if let Some(id) = entry["ruleId"].as_str() {
                used_rules.insert(id.to_owned());
                if !rule_defs.contains_key(id)
                    && let Some(rule) = local_rules.get(id)
                {
                    rule_defs.insert(id.to_owned(), rule.clone());
                }
            }
            results.push(entry);
        }
    }

    let rules: Vec<Value> = used_rules
        .iter()
        .filter_map(|id| rule_defs.get(id).cloned())
        .collect();
    if let Some(obj) = driver.as_object_mut() {
        obj.insert("rules".into(), Value::Array(rules));
    }

    let mut run = json!({
        "tool": { "driver": driver },
        "invocations": [{ "executionSuccessful": assessment.status != Status::Incomplete }],
        "results": results
    });
    if let Some(id) = automation_id {
        run["automationDetails"] = json!({ "id": id });
    }
    json!({
        "version": "2.1.0",
        "$schema": SCHEMA,
        "runs": [run]
    })
}

/// Prefix or populate each result's artifactLocation.uri with the SBOM asset
/// so identical container paths across images stay distinct in Code Scanning.
fn scope_locations(result: &mut Value, sbom_asset: &str) {
    let Some(locations) = result["locations"].as_array_mut() else {
        result["locations"] = json!([{
            "physicalLocation": { "artifactLocation": { "uri": sbom_asset } }
        }]);
        return;
    };
    if locations.is_empty() {
        locations.push(json!({
            "physicalLocation": { "artifactLocation": { "uri": sbom_asset } }
        }));
        return;
    }
    for loc in locations {
        let uri = loc["physicalLocation"]["artifactLocation"]["uri"]
            .as_str()
            .unwrap_or_default()
            .trim_start_matches('/');
        let scoped = if uri.is_empty() {
            sbom_asset.to_owned()
        } else {
            format!("{sbom_asset}/{uri}")
        };
        loc["physicalLocation"]["artifactLocation"]["uri"] = Value::String(scoped);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assessment(status: Status) -> Assessment {
        Assessment {
            status,
            publication_authorized: false,
            scanner: None,
            database: None,
            subjects: Vec::new(),
            problems: Vec::new(),
        }
    }

    #[test]
    fn merges_native_grype_sarif_keeping_errors_deduping_rules_and_scoping_uris() {
        let subject_doc = |uri: &str| {
            json!({
                "version": "2.1.0",
                "runs": [{
                    "tool": {"driver": {
                        "name": "grype", "version": "0.121.3",
                        "rules": [
                            {"id": "CVE-HIGH-pkg", "shortDescription": {"text": "high"}},
                            {"id": "CVE-MED-pkg", "shortDescription": {"text": "medium"}}
                        ]
                    }},
                    "results": [
                        {"ruleId": "CVE-HIGH-pkg", "level": "error", "message": {"text": "high"},
                         "locations": [{"physicalLocation": {"artifactLocation": {"uri": uri}}}]},
                        {"ruleId": "CVE-MED-pkg", "level": "warning", "message": {"text": "med"},
                         "locations": [{"physicalLocation": {"artifactLocation": {"uri": uri}}}]}
                    ]
                }]
            })
        };
        let merged = merge(
            &assessment(Status::Blocked),
            &[
                ("hermes-amd64.spdx.json".into(), subject_doc("")),
                (
                    "pi-amd64.spdx.json".into(),
                    subject_doc("/usr/lib/pkg.json"),
                ),
            ],
            Some("nemoclaw-v1-images/v0.1.0/"),
        );
        let run = &merged["runs"][0];
        assert_eq!(run["automationDetails"]["id"], "nemoclaw-v1-images/v0.1.0/");
        assert_eq!(run["invocations"][0]["executionSuccessful"], true);
        assert_eq!(run["tool"]["driver"]["rules"].as_array().unwrap().len(), 1);
        let results = run["results"].as_array().unwrap();
        assert_eq!(results.len(), 2);
        assert_eq!(
            results[0]["locations"][0]["physicalLocation"]["artifactLocation"]["uri"],
            "hermes-amd64.spdx.json"
        );
        assert_eq!(
            results[1]["locations"][0]["physicalLocation"]["artifactLocation"]["uri"],
            "pi-amd64.spdx.json/usr/lib/pkg.json"
        );
    }

    #[test]
    fn incomplete_scan_marks_execution_unsuccessful() {
        let merged = merge(&assessment(Status::Incomplete), &[], None);
        assert_eq!(
            merged["runs"][0]["invocations"][0]["executionSuccessful"],
            false
        );
        assert!(merged["runs"][0]["results"].as_array().unwrap().is_empty());
    }
}

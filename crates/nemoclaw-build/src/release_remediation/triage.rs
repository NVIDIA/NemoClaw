// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Phase 1 (`release-triage`): stateless unignored SBOM rescanning, stable-vs-RC
//! comparison, pin-surface grouping, ignore-rule obsolescence detection, and
//! open-work deduplication for #15270.

use super::contract::{
    ActionDecision, ContractError, FixKind, FixUnit, IgnoreRuleRef, OpenWorkEntry,
    OpenWorkSnapshot, SCHEMA_VERSION, TrackedWorkItem, TrackedWorkKind, TriagePlan, TriagedFinding,
    dedup_marker, extract_dedup_markers,
};
use crate::images::RUNTIMES;
use crate::release_assessment::{
    Assessment, AssessmentError, Finding, ScanOptions, Status, input, scanner,
};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

const IGNORE_CONFIG_LIMIT: u64 = 1 << 20;
const OPEN_WORK_LIMIT: u64 = 16 << 20;

const NEMOCLAW_REPO: &str = "NVIDIA/NemoClaw";
const FABRIC_REPO: &str = "NVIDIA/NeMo-Fabric";

#[derive(Debug, thiserror::Error)]
pub enum TriageError {
    #[error("triage input: {0}")]
    Input(String),
    #[error(transparent)]
    Assessment(#[from] AssessmentError),
    #[error(transparent)]
    Contract(#[from] ContractError),
    #[error("incomplete {label} SBOM scan: {detail}")]
    IncompleteScan { label: &'static str, detail: String },
}

/// Saved release SBOM bundle inputs for either the stable baseline or an RC candidate.
#[derive(Debug, Clone)]
pub struct BundleInput {
    pub tag: String,
    pub inventory: PathBuf,
    pub sboms: PathBuf,
    pub sbom_directory: PathBuf,
}

/// Inputs required to run Phase 1 (`release-triage`).
#[derive(Debug, Clone)]
pub struct TriageRequest {
    pub stable: BundleInput,
    pub rc: Option<BundleInput>,
    pub grype: PathBuf,
    pub database: PathBuf,
    pub max_database_age: Duration,
    pub timeout: Duration,
    pub ignore_config: PathBuf,
    pub supported_images: Vec<String>,
    pub open_work: Option<PathBuf>,
}

/// Parse a comma-separated list of supported image names into a sorted, deduplicated vector.
pub fn parse_supported_images(csv: &str) -> Result<Vec<String>, TriageError> {
    let mut images = BTreeSet::new();
    for raw in csv.split(',') {
        let name = raw.trim();
        if name.is_empty()
            || !name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err(TriageError::Input(format!(
                "invalid image name {raw:?} in --supported-images"
            )));
        }
        images.insert(name.to_owned());
    }
    if images.is_empty() {
        return Err(TriageError::Input(
            "--supported-images must name at least one image".into(),
        ));
    }
    Ok(images.into_iter().collect())
}

fn read_bounded(path: &Path, limit: u64, label: &str) -> Result<Vec<u8>, TriageError> {
    let file = fs::File::open(path)
        .map_err(|err| TriageError::Input(format!("cannot open {label}: {err}")))?;
    let meta = file
        .metadata()
        .map_err(|err| TriageError::Input(format!("cannot inspect {label}: {err}")))?;
    if !meta.is_file() {
        return Err(TriageError::Input(format!(
            "{label} must be a regular file"
        )));
    }
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|err| TriageError::Input(format!("cannot read {label}: {err}")))?;
    if bytes.is_empty() || bytes.len() as u64 > limit {
        return Err(TriageError::Input(format!(
            "{label} is empty or exceeds its size limit"
        )));
    }
    Ok(bytes)
}

/// Load and parse exact package-scoped ignore rules from `.github/security/grype-ignore.yaml`.
pub fn load_ignore_rules(path: &Path) -> Result<Vec<IgnoreRuleRef>, TriageError> {
    let bytes = read_bounded(path, IGNORE_CONFIG_LIMIT, "ignore config")?;
    parse_ignore_rule_refs(&bytes)
}

fn parse_ignore_rule_refs(bytes: &[u8]) -> Result<Vec<IgnoreRuleRef>, TriageError> {
    let raw_rules = scanner::parse_ignore_rules(bytes).map_err(TriageError::Input)?;
    let mut rules = Vec::with_capacity(raw_rules.len());
    for entry in raw_rules {
        let vulnerability = entry["vulnerability"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                TriageError::Input("ignore rule must define non-empty vulnerability".into())
            })?;
        let package = entry["package"]["name"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                TriageError::Input("ignore rule must define non-empty package.name".into())
            })?;
        let version = entry["package"]["version"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                TriageError::Input("ignore rule must define non-empty package.version".into())
            })?;
        rules.push(IgnoreRuleRef {
            vulnerability: vulnerability.to_owned(),
            package: package.to_owned(),
            version: version.to_owned(),
        });
    }
    Ok(rules)
}

/// Load an optional `OpenWorkSnapshot` JSON file for stateless PR/issue deduplication.
pub fn load_open_work(path: &Path) -> Result<OpenWorkSnapshot, TriageError> {
    let bytes = read_bounded(path, OPEN_WORK_LIMIT, "open-work snapshot")?;
    serde_json::from_slice(&bytes)
        .map_err(|err| TriageError::Input(format!("invalid open-work JSON: {err}")))
}

fn scan_bundle(
    label: &'static str,
    bundle: &BundleInput,
    supported: &BTreeSet<&str>,
    request: &TriageRequest,
) -> Result<Assessment, TriageError> {
    let subjects = input::load(&bundle.inventory, &bundle.sboms, &bundle.sbom_directory)?;
    let filtered: Vec<_> = subjects
        .into_iter()
        .filter(|subject| supported.contains(subject.name.as_str()))
        .collect();
    if filtered.is_empty() {
        return Err(TriageError::Input(format!(
            "{label} bundle contains no subjects matching --supported-images"
        )));
    }
    // Always pass `ignore_config: None` so Grype reports every match, including waived ones.
    let output = scanner::assess(
        &filtered,
        &ScanOptions {
            grype: request.grype.clone(),
            database: request.database.clone(),
            max_database_age: request.max_database_age,
            timeout: request.timeout,
            ignore_config: None,
            include_sarif: false,
        },
    )?;
    if output.assessment.status == Status::Incomplete {
        let mut details: Vec<String> = output
            .assessment
            .problems
            .iter()
            .map(ToString::to_string)
            .collect();
        for subject in &output.assessment.subjects {
            for problem in &subject.problems {
                details.push(format!(
                    "{} ({}): {problem}",
                    subject.name, subject.platform
                ));
            }
        }
        let detail = if details.is_empty() {
            "scanner reported incomplete status".into()
        } else {
            details.join("; ")
        };
        return Err(TriageError::IncompleteScan { label, detail });
    }
    Ok(output.assessment)
}

/// Run unignored Grype scans on stable (and optional RC) SBOM bundles and emit a validated `TriagePlan`.
pub fn run_triage(request: &TriageRequest) -> Result<TriagePlan, TriageError> {
    if request.supported_images.is_empty() {
        return Err(TriageError::Input(
            "supported_images must contain at least one image".into(),
        ));
    }
    let ignore_rules = load_ignore_rules(&request.ignore_config)?;
    let open_work = match &request.open_work {
        Some(path) => load_open_work(path)?,
        None => OpenWorkSnapshot::default(),
    };
    let supported_set: BTreeSet<&str> = request
        .supported_images
        .iter()
        .map(String::as_str)
        .collect();

    let stable_assessment = scan_bundle("stable", &request.stable, &supported_set, request)?;
    let rc_assessment = match &request.rc {
        Some(rc_bundle) => Some((
            rc_bundle.tag.as_str(),
            scan_bundle("rc", rc_bundle, &supported_set, request)?,
        )),
        None => None,
    };

    build_triage_plan(
        &request.stable.tag,
        &stable_assessment,
        rc_assessment.as_ref().map(|(tag, a)| (*tag, a)),
        &request.supported_images,
        &ignore_rules,
        &open_work,
    )
}

type FindingKey = (String, String, String, String, String);

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
enum RuleMatchSite {
    Blocking(FindingKey),
    NonBlocking(String, String, String, String),
}

struct AggregatedFinding {
    key: FindingKey,
    finding: TriagedFinding,
    matched_rules: BTreeSet<IgnoreRuleRef>,
}

fn package_type_from_purl(purl: Option<&str>) -> String {
    purl.and_then(|value| value.strip_prefix("pkg:"))
        .and_then(|rest| rest.split('/').next())
        .filter(|kind| !kind.is_empty())
        .map(str::to_ascii_lowercase)
        .unwrap_or_else(|| "unknown".to_owned())
}

fn rule_matches_finding(rule: &IgnoreRuleRef, finding: &Finding) -> bool {
    finding.package == rule.package
        && finding.version == rule.version
        && (finding.advisory == rule.vulnerability
            || finding
                .aliases
                .iter()
                .any(|alias| alias == &rule.vulnerability))
}

fn severity_rank(severity: &str) -> u8 {
    match severity {
        "Critical" => 2,
        "High" => 1,
        _ => 0,
    }
}

fn aggregate_blocking_findings(
    assessment: &Assessment,
    ignore_rules: &[IgnoreRuleRef],
) -> Vec<AggregatedFinding> {
    struct Accumulator {
        platforms: BTreeSet<String>,
        severity: String,
        fixed_versions: BTreeSet<String>,
        matched_rules: BTreeSet<IgnoreRuleRef>,
    }

    let mut map: BTreeMap<FindingKey, Accumulator> = BTreeMap::new();
    for subject in &assessment.subjects {
        for finding in subject.findings.iter().filter(|f| f.blocks()) {
            let package_type = package_type_from_purl(finding.purl.as_deref());
            let key: FindingKey = (
                subject.name.clone(),
                finding.advisory.clone(),
                finding.package.clone(),
                finding.version.clone(),
                package_type,
            );
            let entry = map.entry(key).or_insert_with(|| Accumulator {
                platforms: BTreeSet::new(),
                severity: finding.severity.clone(),
                fixed_versions: BTreeSet::new(),
                matched_rules: BTreeSet::new(),
            });
            entry.platforms.insert(subject.platform.clone());
            if severity_rank(&finding.severity) > severity_rank(&entry.severity) {
                entry.severity = finding.severity.clone();
            }
            entry
                .fixed_versions
                .extend(finding.fixed_versions.iter().cloned());
            for rule in ignore_rules {
                if rule_matches_finding(rule, finding) {
                    entry.matched_rules.insert(rule.clone());
                }
            }
        }
    }

    map.into_iter()
        .map(|(key, acc)| {
            let waived = !acc.matched_rules.is_empty();
            let finding = TriagedFinding {
                image: key.0.clone(),
                platforms: acc.platforms.into_iter().collect(),
                advisory: key.1.clone(),
                severity: acc.severity,
                package: key.2.clone(),
                version: key.3.clone(),
                package_type: key.4.clone(),
                fixed_versions: acc.fixed_versions.into_iter().collect(),
                waived,
            };
            AggregatedFinding {
                key,
                finding,
                matched_rules: acc.matched_rules,
            }
        })
        .collect()
}

fn collect_rule_match_sites(
    assessment: &Assessment,
    ignore_rules: &[IgnoreRuleRef],
) -> BTreeMap<IgnoreRuleRef, BTreeSet<RuleMatchSite>> {
    let mut sites: BTreeMap<IgnoreRuleRef, BTreeSet<RuleMatchSite>> = BTreeMap::new();
    for subject in &assessment.subjects {
        for finding in &subject.findings {
            let site = if finding.blocks() {
                RuleMatchSite::Blocking((
                    subject.name.clone(),
                    finding.advisory.clone(),
                    finding.package.clone(),
                    finding.version.clone(),
                    package_type_from_purl(finding.purl.as_deref()),
                ))
            } else {
                RuleMatchSite::NonBlocking(
                    subject.name.clone(),
                    finding.advisory.clone(),
                    finding.package.clone(),
                    finding.version.clone(),
                )
            };
            for rule in ignore_rules {
                if rule_matches_finding(rule, finding) {
                    sites.entry(rule.clone()).or_default().insert(site.clone());
                }
            }
        }
    }
    sites
}

fn is_runtime_image(image: &str) -> bool {
    RUNTIMES.contains(&image)
}

fn is_python_base_package(package: &str, package_type: &str) -> bool {
    matches!(package, "python" | "python3" | "cpython")
        || (package_type == "pypi" && matches!(package, "pip" | "setuptools" | "wheel"))
}

fn is_node_base_package(package: &str) -> bool {
    matches!(package, "node" | "nodejs" | "npm")
}

fn classify_finding(
    finding: &TriagedFinding,
    shared_agent_npm: &BTreeSet<(&str, &str, &str)>,
) -> (String, FixKind) {
    if is_runtime_image(&finding.image) {
        if finding.package_type == "deb" {
            return (format!("runtime-apt/{}", finding.image), FixKind::AptPin);
        }
        return (
            format!("upstream-runtime/{}", finding.image),
            FixKind::UpstreamBlocked,
        );
    }

    if finding.image == "ollama-proxy" {
        return ("base-image/ollama-proxy".to_owned(), FixKind::BaseImage);
    }

    if finding.package_type == "deb"
        || is_python_base_package(&finding.package, &finding.package_type)
    {
        return ("base-image/python".to_owned(), FixKind::BaseImage);
    }

    if is_node_base_package(&finding.package)
        || (finding.package_type == "npm"
            && shared_agent_npm.contains(&(
                finding.advisory.as_str(),
                finding.package.as_str(),
                finding.version.as_str(),
            )))
    {
        return ("base-image/node".to_owned(), FixKind::BaseImage);
    }

    if finding.package == "bun" {
        return ("base-image/bun".to_owned(), FixKind::BaseImage);
    }

    (
        format!("upstream-fabric/{}", finding.image),
        FixKind::FabricRevision,
    )
}

struct OpenWorkIndex<'a> {
    nemoclaw_prs: BTreeMap<String, &'a OpenWorkEntry>,
    nemoclaw_issues: BTreeMap<String, &'a OpenWorkEntry>,
    fabric_issues: BTreeMap<String, &'a OpenWorkEntry>,
}

impl<'a> OpenWorkIndex<'a> {
    fn from_snapshot(snapshot: &'a OpenWorkSnapshot) -> Self {
        Self {
            nemoclaw_prs: index_entries(&snapshot.nemoclaw_prs),
            nemoclaw_issues: index_entries(&snapshot.nemoclaw_issues),
            fabric_issues: index_entries(&snapshot.fabric_issues),
        }
    }

    fn decide(&self, unit_id: &str, kind: FixKind) -> (ActionDecision, Option<TrackedWorkItem>) {
        let to_item =
            |entry: &OpenWorkEntry, repo: &str, work_kind: TrackedWorkKind| TrackedWorkItem {
                repository: repo.to_owned(),
                kind: work_kind,
                number: entry.number,
                url: entry.url.clone(),
                head_branch: entry.head_branch.clone(),
                draft: entry.draft,
            };

        match kind {
            FixKind::AptPin | FixKind::BaseImage => {
                if let Some(pr) = self.nemoclaw_prs.get(unit_id) {
                    let action = if pr.draft == Some(false) {
                        ActionDecision::SkipAlreadyTracked
                    } else {
                        ActionDecision::UpdatePr
                    };
                    return (
                        action,
                        Some(to_item(pr, NEMOCLAW_REPO, TrackedWorkKind::PullRequest)),
                    );
                }
                if let Some(issue) = self.nemoclaw_issues.get(unit_id) {
                    return (
                        ActionDecision::SkipAlreadyTracked,
                        Some(to_item(issue, NEMOCLAW_REPO, TrackedWorkKind::Issue)),
                    );
                }
                (ActionDecision::ProposePr, None)
            }
            FixKind::FabricRevision => {
                if let Some(pr) = self.nemoclaw_prs.get(unit_id) {
                    let action = if pr.draft == Some(false) {
                        ActionDecision::SkipAlreadyTracked
                    } else {
                        ActionDecision::UpdatePr
                    };
                    return (
                        action,
                        Some(to_item(pr, NEMOCLAW_REPO, TrackedWorkKind::PullRequest)),
                    );
                }
                if let Some(issue) = self.fabric_issues.get(unit_id) {
                    return (
                        ActionDecision::UpdateUpstreamIssue,
                        Some(to_item(issue, FABRIC_REPO, TrackedWorkKind::Issue)),
                    );
                }
                if let Some(issue) = self.nemoclaw_issues.get(unit_id) {
                    return (
                        ActionDecision::UpdateUpstreamIssue,
                        Some(to_item(issue, NEMOCLAW_REPO, TrackedWorkKind::Issue)),
                    );
                }
                (ActionDecision::OpenUpstreamIssue, None)
            }
            FixKind::UpstreamBlocked => {
                if let Some(issue) = self.nemoclaw_issues.get(unit_id) {
                    return (
                        ActionDecision::SkipAlreadyTracked,
                        Some(to_item(issue, NEMOCLAW_REPO, TrackedWorkKind::Issue)),
                    );
                }
                if let Some(pr) = self.nemoclaw_prs.get(unit_id) {
                    return (
                        ActionDecision::SkipAlreadyTracked,
                        Some(to_item(pr, NEMOCLAW_REPO, TrackedWorkKind::PullRequest)),
                    );
                }
                if let Some(issue) = self.fabric_issues.get(unit_id) {
                    return (
                        ActionDecision::SkipAlreadyTracked,
                        Some(to_item(issue, FABRIC_REPO, TrackedWorkKind::Issue)),
                    );
                }
                (ActionDecision::SkipUpstreamBlocked, None)
            }
        }
    }
}

fn index_entries(entries: &[OpenWorkEntry]) -> BTreeMap<String, &OpenWorkEntry> {
    let mut index: BTreeMap<String, &OpenWorkEntry> = BTreeMap::new();
    for entry in entries {
        for unit_id in extract_dedup_markers(&entry.body) {
            index
                .entry(unit_id)
                .and_modify(|existing| {
                    if entry.number < existing.number {
                        *existing = entry;
                    }
                })
                .or_insert(entry);
        }
    }
    index
}

/// Build and validate a deterministic `TriagePlan` from completed unignored assessments.
pub fn build_triage_plan(
    stable_tag: &str,
    stable: &Assessment,
    rc: Option<(&str, &Assessment)>,
    supported_images: &[String],
    ignore_rules: &[IgnoreRuleRef],
    open_work: &OpenWorkSnapshot,
) -> Result<TriagePlan, TriageError> {
    let active_assessment = rc.map_or(stable, |(_, assessment)| assessment);
    let grype_db_built = active_assessment
        .database
        .as_ref()
        .map(|db| db.built.clone())
        .filter(|built| !built.trim().is_empty())
        .ok_or_else(|| TriageError::IncompleteScan {
            label: if rc.is_some() { "rc" } else { "stable" },
            detail: "missing vulnerability database build timestamp".into(),
        })?;

    let stable_findings = aggregate_blocking_findings(stable, ignore_rules);
    let (fixed_in_rc, active_findings) = match rc {
        Some((_, rc_assessment)) => {
            let rc_findings = aggregate_blocking_findings(rc_assessment, ignore_rules);
            let rc_images: BTreeSet<&str> = rc_assessment
                .subjects
                .iter()
                .map(|s| s.name.as_str())
                .collect();
            let rc_present: BTreeSet<(&str, &str, &str)> = rc_findings
                .iter()
                .map(|f| {
                    (
                        f.finding.image.as_str(),
                        f.finding.advisory.as_str(),
                        f.finding.package.as_str(),
                    )
                })
                .collect();
            let fixed = stable_findings
                .into_iter()
                .filter(|f| {
                    rc_images.contains(f.finding.image.as_str())
                        && !rc_present.contains(&(
                            f.finding.image.as_str(),
                            f.finding.advisory.as_str(),
                            f.finding.package.as_str(),
                        ))
                })
                .map(|f| f.finding)
                .collect();
            (fixed, rc_findings)
        }
        None => (Vec::new(), stable_findings),
    };

    let rule_match_sites = collect_rule_match_sites(active_assessment, ignore_rules);
    let obsolete_ignore_rules: Vec<IgnoreRuleRef> = ignore_rules
        .iter()
        .filter(|rule| !rule_match_sites.contains_key(*rule))
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();

    // Identify npm findings present in two or more distinct agent images; those come from
    // the shared Node.js base image rather than a single harness's Fabric lockfile.
    let mut agent_npm_images: BTreeMap<(&str, &str, &str), BTreeSet<&str>> = BTreeMap::new();
    for item in &active_findings {
        let f = &item.finding;
        if !is_runtime_image(&f.image) && f.image != "ollama-proxy" && f.package_type == "npm" {
            agent_npm_images
                .entry((f.advisory.as_str(), f.package.as_str(), f.version.as_str()))
                .or_default()
                .insert(f.image.as_str());
        }
    }
    let shared_agent_npm: BTreeSet<(&str, &str, &str)> = agent_npm_images
        .into_iter()
        .filter_map(|(key, images)| (images.len() >= 2).then_some(key))
        .collect();

    struct UnitAccumulator {
        kind: FixKind,
        images: BTreeSet<String>,
        findings: Vec<TriagedFinding>,
        finding_sites: BTreeSet<RuleMatchSite>,
        matched_rules: BTreeSet<IgnoreRuleRef>,
    }

    let mut grouped: BTreeMap<String, UnitAccumulator> = BTreeMap::new();
    for item in &active_findings {
        let (unit_id, kind) = classify_finding(&item.finding, &shared_agent_npm);
        let acc = grouped.entry(unit_id).or_insert_with(|| UnitAccumulator {
            kind,
            images: BTreeSet::new(),
            findings: Vec::new(),
            finding_sites: BTreeSet::new(),
            matched_rules: BTreeSet::new(),
        });
        acc.images.insert(item.finding.image.clone());
        acc.findings.push(item.finding.clone());
        acc.finding_sites
            .insert(RuleMatchSite::Blocking(item.key.clone()));
        acc.matched_rules.extend(item.matched_rules.iter().cloned());
    }

    let open_index = OpenWorkIndex::from_snapshot(open_work);
    let mut fix_units = Vec::with_capacity(grouped.len());
    for (unit_id, acc) in grouped {
        let marker = dedup_marker(&unit_id)?;
        let (action, tracked) = open_index.decide(&unit_id, acc.kind);
        let unit_obsolete_rules = if acc.kind == FixKind::UpstreamBlocked {
            Vec::new()
        } else {
            acc.matched_rules
                .into_iter()
                .filter(|rule| {
                    rule_match_sites
                        .get(rule)
                        .is_some_and(|sites| sites.is_subset(&acc.finding_sites))
                })
                .collect()
        };
        fix_units.push(FixUnit {
            unit_id,
            dedup_marker: marker,
            images: acc.images.into_iter().collect(),
            kind: acc.kind,
            action,
            findings: acc.findings,
            obsolete_ignore_rules: unit_obsolete_rules,
            tracked,
        });
    }

    let supported_sorted: Vec<String> = supported_images
        .iter()
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();

    let plan = TriagePlan {
        schema_version: SCHEMA_VERSION,
        stable_tag: stable_tag.to_owned(),
        rc_tag: rc.map(|(tag, _)| tag.to_owned()),
        grype_db_built,
        supported_images: supported_sorted,
        fixed_in_rc,
        fix_units,
        obsolete_ignore_rules,
    };
    plan.validate()?;
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::release_assessment::{DatabaseEvidence, SubjectReport};

    fn make_assessment(subjects: Vec<SubjectReport>) -> Assessment {
        Assessment {
            status: Status::Blocked,
            publication_authorized: false,
            scanner: None,
            database: Some(DatabaseEvidence {
                schema_version: "v6.1".into(),
                built: "2026-12-11T06:24:32Z".into(),
                age_seconds: 60,
            }),
            subjects,
            problems: Vec::new(),
        }
    }

    fn make_subject(name: &str, platform: &str, findings: Vec<Finding>) -> SubjectReport {
        SubjectReport {
            name: name.into(),
            reference: format!(
                "ghcr.io/nvidia/nemoclaw/v1/{name}@sha256:{}",
                "a".repeat(64)
            ),
            platform: platform.into(),
            sbom_sha256: "b".repeat(64),
            sbom_asset: format!("{name}-{platform}.spdx.json"),
            findings,
            problems: Vec::new(),
            suppressed_matches: 0,
        }
    }

    fn make_finding(
        advisory: &str,
        package: &str,
        version: &str,
        purl: &str,
        fixed: &str,
    ) -> Finding {
        Finding {
            advisory: advisory.into(),
            package: package.into(),
            version: version.into(),
            purl: Some(purl.into()),
            severity: "High".into(),
            fixed_versions: vec![fixed.into()],
            aliases: Vec::new(),
        }
    }

    #[test]
    fn shared_ignore_rule_across_two_runtime_units_is_not_pruned_by_either_unit() {
        let apt_finding = || {
            make_finding(
                "CVE-2026-109518",
                "apt",
                "2.8.3",
                "pkg:deb/ubuntu/apt@2.8.3",
                "2.8.4ubuntu0.1",
            )
        };
        let assessment = make_assessment(vec![
            make_subject("vllm", "linux/amd64", vec![apt_finding()]),
            make_subject("llama-cpp", "linux/amd64", vec![apt_finding()]),
        ]);
        let rules = vec![IgnoreRuleRef {
            vulnerability: "CVE-2026-109518".into(),
            package: "apt".into(),
            version: "2.8.3".into(),
        }];
        let plan = build_triage_plan(
            "v0.1.0",
            &assessment,
            None,
            &["vllm".into(), "llama-cpp".into()],
            &rules,
            &OpenWorkSnapshot::default(),
        )
        .unwrap();
        assert!(plan.obsolete_ignore_rules.is_empty());
        assert_eq!(plan.fix_units.len(), 2);
        for unit in &plan.fix_units {
            assert!(unit.findings[0].waived);
            assert!(unit.obsolete_ignore_rules.is_empty());
        }
    }

    #[test]
    fn parse_supported_images_rejects_empty_and_invalid_entries() {
        assert_eq!(
            parse_supported_images(" vllm , hermes , vllm ").unwrap(),
            vec!["hermes", "vllm"]
        );
        assert!(parse_supported_images("").is_err());
        assert!(parse_supported_images("vllm,").is_err());
        assert!(parse_supported_images("VLLM").is_err());
    }

    #[test]
    fn duplicate_open_work_markers_pick_lowest_number_deterministically() {
        let marker = dedup_marker("runtime-apt/vllm").unwrap();
        let snapshot = OpenWorkSnapshot {
            nemoclaw_prs: vec![
                OpenWorkEntry {
                    number: 500,
                    title: "newer".into(),
                    body: marker.clone(),
                    url: "https://github.com/NVIDIA/NemoClaw/pull/500".into(),
                    draft: Some(true),
                    head_branch: Some("newer".into()),
                },
                OpenWorkEntry {
                    number: 410,
                    title: "older".into(),
                    body: marker,
                    url: "https://github.com/NVIDIA/NemoClaw/pull/410".into(),
                    draft: Some(true),
                    head_branch: Some("older".into()),
                },
            ],
            ..OpenWorkSnapshot::default()
        };
        let index = OpenWorkIndex::from_snapshot(&snapshot);
        let (action, tracked) = index.decide("runtime-apt/vllm", FixKind::AptPin);
        assert_eq!(action, ActionDecision::UpdatePr);
        assert_eq!(tracked.unwrap().number, 410);
    }
}

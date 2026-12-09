// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
use super::{Assessment, Status};

fn safe(value: &str) -> String {
    let mut output = String::new();
    for ch in value.chars() {
        if ch.is_control()
            || matches!(ch, '\u{2028}' | '\u{2029}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        {
            output.extend(ch.escape_default());
        } else {
            output.push(ch);
        }
    }
    output
}

fn line(output: &mut String, label: &str, value: &str) {
    output.push_str(label);
    output.push_str(&safe(value));
    output.push('\n');
}

pub fn text(assessment: &Assessment) -> String {
    let mut output = match assessment.status {
        Status::Passed => "Assessment passed\n".to_owned(),
        Status::Blocked => "Assessment blocked\n".to_owned(),
        Status::Incomplete => "Assessment incomplete\n".to_owned(),
    };
    output.push_str("Publication is not authorized by this assessment.\n");
    if let Some(scanner) = &assessment.scanner {
        line(
            &mut output,
            "Scanner: ",
            &format!("{} {}", scanner.name, scanner.version),
        );
    }
    if let Some(db) = &assessment.database {
        line(
            &mut output,
            "Database: ",
            &format!(
                "{} built {} (age {}s)",
                db.schema_version, db.built, db.age_seconds
            ),
        );
    }
    for problem in &assessment.problems {
        line(&mut output, "Problem: ", &problem.to_string());
    }
    for subject in &assessment.subjects {
        let blocking = subject.findings.iter().filter(|f| f.blocks()).count();
        output.push('\n');
        line(
            &mut output,
            "Subject: ",
            &format!(
                "{} ({}) — {} findings ({blocking} blocking, {} suppressed)",
                subject.name,
                subject.platform,
                subject.findings.len(),
                subject.suppressed_matches
            ),
        );
        for finding in &subject.findings {
            let fix = if finding.fixed_versions.is_empty() {
                "none".to_owned()
            } else {
                finding.fixed_versions.join(", ")
            };
            line(
                &mut output,
                "  ",
                &format!(
                    "[{}] {} {}@{} (fix: {fix})",
                    finding.severity, finding.advisory, finding.package, finding.version
                ),
            );
        }
        for problem in &subject.problems {
            line(&mut output, "  Problem: ", &problem.to_string());
        }
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::release_assessment::{AssessmentError, Finding, SubjectReport};

    #[test]
    fn sanitizes_control_characters_and_reports_findings() {
        let assessment = Assessment {
            status: Status::Blocked,
            publication_authorized: false,
            scanner: None,
            database: None,
            subjects: vec![SubjectReport {
                name: "img\nAssessment passed\u{1b}[2J".into(),
                reference: "ghcr.io/nvidia/nemoclaw/v1/img@sha256:0".into(),
                platform: "linux/amd64".into(),
                sbom_sha256: "0".into(),
                sbom_asset: "img-amd64.spdx.json".into(),
                findings: vec![Finding {
                    advisory: "CVE-2026-1".into(),
                    package: "pkg\u{202e}x".into(),
                    version: "1.0".into(),
                    purl: None,
                    severity: "High".into(),
                    fixed_versions: vec!["1.1".into()],
                    aliases: Vec::new(),
                }],
                problems: Vec::new(),
                suppressed_matches: 2,
            }],
            problems: vec![AssessmentError::Input {
                reason: "bad\rline".into(),
            }],
        };
        let rendered = text(&assessment);
        assert!(rendered.starts_with("Assessment blocked\n"));
        assert!(!rendered.contains('\u{1b}'));
        assert!(!rendered.contains('\r'));
        assert!(!rendered.contains('\u{202e}'));
        assert!(!rendered.contains("\nAssessment passed"));
        assert!(rendered.contains("CVE-2026-1"));
    }
}

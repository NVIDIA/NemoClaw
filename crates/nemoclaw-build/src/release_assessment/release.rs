// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Bind a fresh assessment to saved release inputs and verify promotion digests.
use super::{Assessment, AssessmentError, Status, Subject, input};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

/// Native runtime images included alongside the release agents and proxy.
pub const RELEASE_RUNTIMES: [&str; 3] = ["vllm", "ollama", "llama-cpp"];

#[derive(Debug, Serialize)]
pub struct ReleaseEvidence {
    pub schema_version: u8,
    pub status: Status,
    pub publication_authorized: bool,
    pub release_tag: String,
    pub controller_revision: String,
    pub inventory_sha256: String,
    pub sboms_sha256: String,
    pub assessment_sha256: String,
    pub ignore_config_sha256: String,
}

#[derive(Debug, Serialize)]
pub struct ReleaseCatalog {
    pub candidate_revision: String,
    pub source_revision: String,
    pub agents: Vec<String>,
    pub images: Vec<String>,
}

/// Validate candidate-produced agent names as inert data in the trusted controller.
pub fn catalog(
    bytes: &[u8],
    candidate_revision: &str,
    source_revision: &str,
) -> Result<ReleaseCatalog, AssessmentError> {
    let value = document(bytes)?;
    if !hex(candidate_revision, 40)
        || !hex(source_revision, 40)
        || value["candidate_revision"] != candidate_revision
        || value["source_revision"] != source_revision
        || value.as_object().is_none_or(|v| v.len() != 3)
    {
        return Err(invalid(
            "candidate image catalog does not match the tag and selected source",
        ));
    }
    let names = value["agents"]
        .as_array()
        .filter(|v| !v.is_empty() && v.len() <= 128)
        .ok_or_else(|| invalid("candidate image catalog must contain production agents"))?;
    let mut agents = BTreeSet::new();
    for name in names {
        let name = name
            .as_str()
            .ok_or_else(|| invalid("candidate image name is invalid"))?;
        if name.is_empty()
            || name.len() > 64
            || !name
                .bytes()
                .next()
                .is_some_and(|v| v.is_ascii_lowercase() || v.is_ascii_digit())
            || !name
                .bytes()
                .all(|v| v.is_ascii_lowercase() || v.is_ascii_digit() || v == b'-')
            || matches!(
                name,
                "dummy"
                    | "ollama-proxy"
                    | "vllm"
                    | "ollama"
                    | "llama-cpp"
                    | "supervisor"
                    | "lint"
                    | "unit-tests"
                    | "reference-tests"
                    | "proxy-tests"
            )
            || !agents.insert(name.to_string())
        {
            return Err(invalid(
                "candidate image catalog contains an unsafe, duplicate, or non-production agent",
            ));
        }
    }
    let agents: Vec<_> = agents.into_iter().collect();
    let images = agents
        .iter()
        .cloned()
        .chain(
            std::iter::once("ollama-proxy")
                .chain(RELEASE_RUNTIMES)
                .map(str::to_string),
        )
        .collect();
    Ok(ReleaseCatalog {
        candidate_revision: candidate_revision.into(),
        source_revision: source_revision.into(),
        agents,
        images,
    })
}

fn invalid(reason: &str) -> AssessmentError {
    AssessmentError::Input {
        reason: reason.into(),
    }
}

pub(crate) fn hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
}

pub(crate) fn digest(value: &str) -> bool {
    value
        .strip_prefix("sha256:")
        .is_some_and(|value| hex(value, 64))
}

fn hash(bytes: &[u8]) -> String {
    crate::hex(&Sha256::digest(bytes))
}

fn document(bytes: &[u8]) -> Result<Value, AssessmentError> {
    if bytes.is_empty() || bytes.len() > 16_000_000 {
        return Err(invalid("release evidence document is empty or oversized"));
    }
    serde_json::from_slice(bytes)
        .map_err(|_| invalid("release evidence document is not valid JSON"))
}

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, AssessmentError> {
    value[key]
        .as_str()
        .filter(|v| !v.is_empty() && !v.chars().any(char::is_control))
        .ok_or_else(|| invalid("release evidence has a missing or invalid identity"))
}

type Inventory = (BTreeMap<String, Value>, BTreeSet<(String, String)>);

fn inventories(bytes: &[u8]) -> Result<Inventory, AssessmentError> {
    let doc = document(bytes)?;
    let subjects = input::expected_subjects(&doc)
        .map_err(|reason| invalid(&reason))?
        .into_keys()
        .collect();
    let entries = doc
        .as_array()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| invalid("release inventory must contain expected images"))?;
    let mut images = BTreeMap::new();
    let mut repositories = BTreeSet::new();
    for entry in entries {
        let name = text(entry, "name")?;
        let repository = text(entry, "repository")?;
        let index_digest = text(entry, "index_digest")?;
        if !name
            .bytes()
            .all(|v| v.is_ascii_alphanumeric() || matches!(v, b'-' | b'_'))
            || !repository.contains('/')
            || repository.contains(['@', ':'])
            || !digest(index_digest)
            || !repositories.insert(repository.to_owned())
            || images.insert(name.to_owned(), entry.clone()).is_some()
        {
            return Err(invalid(
                "release inventory contains an invalid or duplicate image",
            ));
        }
    }
    Ok((images, subjects))
}

#[allow(
    clippy::too_many_arguments,
    reason = "controller binds distinct verified evidence slices explicitly"
)]
pub fn bind(
    tag: &str,
    controller_revision: &str,
    inventory: &[u8],
    mapping: &[u8],
    subjects: &[Subject],
    assessment: &Assessment,
    ignore_config_bytes: &[u8],
    reviewed_policy_sha256: &str,
) -> Result<ReleaseEvidence, AssessmentError> {
    let Some(version) = tag.strip_prefix("v0.1.") else {
        return Err(invalid("release tag must name a v0.1 release"));
    };
    let (patch, suffix) = version.split_once('-').unwrap_or((version, ""));
    if patch.is_empty()
        || !patch.bytes().all(|v| v.is_ascii_digit())
        || (version.contains('-') && suffix.is_empty())
        || !suffix
            .bytes()
            .all(|v| v.is_ascii_alphanumeric() || matches!(v, b'.' | b'-'))
        || !hex(controller_revision, 40)
    {
        return Err(invalid("release tag or controller revision is invalid"));
    }
    if subjects.is_empty()
        || subjects.len() != assessment.subjects.len()
        || assessment.status == Status::Incomplete
        || assessment.publication_authorized
        || !assessment.problems.is_empty()
        || assessment.scanner.is_none()
        || assessment.database.is_none()
        || assessment.subjects.iter().any(|v| !v.problems.is_empty())
    {
        return Err(invalid("a release needs a complete fresh assessment"));
    }
    let ignore_config_sha256 = hash(ignore_config_bytes);
    if !hex(reviewed_policy_sha256, 64) || ignore_config_sha256 != reviewed_policy_sha256 {
        return Err(invalid(
            "ignore config checksum differs from the controller's reviewed checksum",
        ));
    }
    let (_, expected_subjects) = inventories(inventory)?;
    if expected_subjects
        != subjects
            .iter()
            .map(|v| (v.reference.clone(), v.platform.clone()))
            .collect()
    {
        return Err(invalid(
            "release inventory differs from the exact verified subject set",
        ));
    }
    let assessment_bytes = serde_json::to_vec(assessment)
        .map_err(|_| invalid("could not encode release assessment"))?;
    Ok(ReleaseEvidence {
        schema_version: 1,
        status: assessment.status,
        publication_authorized: false,
        release_tag: tag.into(),
        controller_revision: controller_revision.into(),
        inventory_sha256: hash(inventory),
        sboms_sha256: hash(mapping),
        assessment_sha256: hash(&assessment_bytes),
        ignore_config_sha256,
    })
}

/// Compare fresh registry observations to the approved immutable inventory.
pub fn verify_promoted(expected: &[u8], actual: &[u8]) -> Result<(), AssessmentError> {
    let expected = inventories(expected)?;
    let actual = inventories(actual)?;
    if expected != actual {
        return Err(invalid(
            "release image indexes or platform manifests changed after assessment",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn candidate_catalog_is_bound_to_the_tag_and_selected_image_source() {
        let candidate = "a".repeat(40);
        let source = "b".repeat(40);
        let bytes = serde_json::to_vec(&json!({
            "candidate_revision": candidate,
            "source_revision": source,
            "agents": ["pi", "hermes"]
        }))
        .unwrap();
        let cat = catalog(&bytes, &candidate, &source).unwrap();
        assert_eq!(cat.agents, ["hermes", "pi"]);
        assert_eq!(
            cat.images,
            [
                "hermes",
                "pi",
                "ollama-proxy",
                "vllm",
                "ollama",
                "llama-cpp"
            ]
        );
        assert!(catalog(&bytes, &"c".repeat(40), &source).is_err());
        let bad = serde_json::to_vec(&json!({
            "candidate_revision": candidate,
            "source_revision": source,
            "agents": ["dummy"]
        }))
        .unwrap();
        assert!(catalog(&bad, &candidate, &source).is_err());
    }

    #[test]
    fn promotion_requires_the_same_index_and_every_platform_manifest() {
        let inv = |arm_digest: &str| {
            serde_json::to_vec(&json!([{
                "name": "hermes",
                "repository": "ghcr.io/nvidia/nemoclaw/v1/hermes",
                "index_digest": format!("sha256:{}", "1".repeat(64)),
                "manifests": {"manifests": [
                    {"digest": format!("sha256:{}", "2".repeat(64)), "platform": {"os": "linux", "architecture": "amd64"}},
                    {"digest": arm_digest, "platform": {"os": "linux", "architecture": "arm64"}}
                ]}
            }]))
            .unwrap()
        };
        let good = inv(&format!("sha256:{}", "3".repeat(64)));
        let drifted = inv(&format!("sha256:{}", "4".repeat(64)));
        assert!(verify_promoted(&good, &good).is_ok());
        assert!(verify_promoted(&good, &drifted).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn incomplete_and_blocked_assessments_remain_available_but_cannot_publish() {
        use std::{fs, os::unix::fs::PermissionsExt, process::Command};
        let workflow: Value =
            serde_saphyr::from_str(include_str!("../../../../.github/workflows/release.yml"))
                .unwrap();
        let action: Value = serde_saphyr::from_str(include_str!(
            "../../../../.github/actions/release-assessment/action.yml"
        ))
        .unwrap();
        let gate = action["runs"]["steps"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["id"] == "gate")
            .unwrap()["run"]
            .as_str()
            .unwrap();
        for (job, pass_name, passing) in [
            ("assess", "Require a passing release policy", &[0][..]),
            (
                "candidate-security",
                "Report the result without disclosing findings",
                &[0, 2],
            ),
        ] {
            let steps = workflow["jobs"][job]["steps"].as_array().unwrap();
            let pass = steps.iter().find(|v| v["name"] == pass_name).unwrap()["run"]
                .as_str()
                .unwrap();
            for result in [0, 2, 3] {
                let root = tempfile::tempdir().unwrap();
                let bin = root.path().join("bin");
                fs::create_dir(&bin).unwrap();
                let cargo = bin.join("cargo");
                fs::write(&cargo, "#!/bin/sh\n/bin/mkdir \"$RUNNER_TEMP/security-report\"\nprintf '%s' 'retained findings' > \"$RUNNER_TEMP/security-report/assessment.json\"\nexit \"$ASSESSMENT_RESULT\"\n").unwrap();
                fs::set_permissions(cargo, fs::Permissions::from_mode(0o700)).unwrap();
                let output_file = root.path().join("outputs");
                let output = Command::new("/bin/bash")
                    .args(["-euo", "pipefail", "-c", gate])
                    .env_clear()
                    .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
                    .env("RUNNER_TEMP", root.path())
                    .env("GITHUB_OUTPUT", &output_file)
                    .env("TAG", "v0.1.0")
                    .env("CONTROLLER_REVISION", "a".repeat(40))
                    .env("POLICY_SHA256", "b".repeat(64))
                    .env("ASSESSMENT_RESULT", result.to_string())
                    .output()
                    .unwrap();
                assert!(
                    output.status.success(),
                    "{job}: {}",
                    String::from_utf8_lossy(&output.stderr)
                );
                let outputs = fs::read_to_string(output_file).unwrap();
                assert!(
                    outputs.lines().any(|v| v == "report=true"),
                    "{job}: {outputs}"
                );
                let pass_out = Command::new("/bin/bash")
                    .args(["-euo", "pipefail", "-c", pass])
                    .env_clear()
                    .env("RESULT", result.to_string())
                    .env("GITHUB_STEP_SUMMARY", root.path().join("summary"))
                    .output()
                    .unwrap();
                assert_eq!(
                    pass_out.status.success(),
                    passing.contains(&result),
                    "{job}: exit {result}"
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn sarif_upload_refuses_truncation_and_keeps_the_complete_local_report() {
        use std::{fs, os::unix::fs::PermissionsExt, process::Command};
        let workflow: Value =
            serde_saphyr::from_str(include_str!("../../../../.github/workflows/release.yml"))
                .unwrap();
        let script = workflow["jobs"]["assess"]["steps"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["name"] == "Report findings to code scanning")
            .unwrap()["run"]
            .as_str()
            .unwrap();
        for (count, allowed) in [(5000, true), (5001, false)] {
            let root = tempfile::tempdir().unwrap();
            let bin = root.path().join("bin");
            let report = root.path().join("security-report");
            fs::create_dir(&bin).unwrap();
            fs::create_dir(&report).unwrap();
            let gh = bin.join("gh");
            fs::write(&gh, "#!/bin/sh\nprintf 'called\n' >> \"$RUNNER_TEMP/calls\"\ncase \"$*\" in *--method*POST*) printf 'upload-id\n' ;; *) printf 'complete\n' ;; esac\n").unwrap();
            fs::set_permissions(gh, fs::Permissions::from_mode(0o700)).unwrap();
            let bytes =
                serde_json::to_vec(&json!({"runs":[{"results":vec![json!({});count]}]})).unwrap();
            let path = report.join("assessment.sarif");
            fs::write(&path, &bytes).unwrap();
            let output = Command::new("/bin/bash")
                .args(["-euo", "pipefail", "-c", script])
                .env_clear()
                .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
                .env("RUNNER_TEMP", root.path())
                .env("GITHUB_REPOSITORY", "fixture/repo")
                .env("CANDIDATE_REVISION", "2".repeat(40))
                .env("TAG", "v0.1.0-rc1")
                .output()
                .unwrap();
            assert_eq!(output.status.success(), allowed);
            assert_eq!(root.path().join("calls").exists(), allowed);
            assert_eq!(fs::read(path).unwrap(), bytes);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_final_release_publishes_only_images_a_release_candidate_staged() {
        use std::{fs, os::unix::fs::PermissionsExt, process::Command};
        let workflow: Value =
            serde_saphyr::from_str(include_str!("../../../../.github/workflows/release.yml"))
                .unwrap();
        let script = workflow["jobs"]["assess"]["steps"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["name"] == "Require a tested release candidate")
            .unwrap()["run"]
            .as_str()
            .unwrap();
        let inventory = |images: &[(&str, &[&str])]| {
            let images: Vec<Value> = images
                .iter()
                .map(|(name, platforms)| {
                    json!({
                        "name": name,
                        "repository": format!("ghcr.io/nvidia/nemoclaw/v1/{name}"),
                        "index_digest": "sha256:index",
                        "manifests": {"manifests": platforms.iter().map(|d| json!({"digest": d})).collect::<Vec<_>>()},
                    })
                })
                .collect();
            serde_json::to_vec(&images).unwrap()
        };
        let tested = inventory(&[("pi", &["sha256:a", "sha256:b"]), ("proxy", &["sha256:c"])]);
        let reordered = inventory(&[("proxy", &["sha256:c"]), ("pi", &["sha256:b", "sha256:a"])]);
        let changed = inventory(&[("pi", &["sha256:a", "sha256:d"]), ("proxy", &["sha256:c"])]);
        for (candidates, final_checksum, allowed) in [
            (vec![("v0.1.1-rc2", reordered.clone())], hash(&tested), true),
            (vec![("v0.1.1-rc1", changed.clone())], hash(&tested), false),
            (vec![("v0.1.10-rc1", tested.clone())], hash(&tested), false),
            (vec![("v0.1.1-rc2", tested.clone())], hash(b"other"), false),
        ] {
            let root = tempfile::tempdir().unwrap();
            let fixture = root.path().join("fixture");
            let bin = root.path().join("bin");
            fs::create_dir(&fixture).unwrap();
            fs::create_dir(&bin).unwrap();
            fs::write(fixture.join("v0.1.1.json"), &tested).unwrap();
            let mut tags = String::from("v0.1.1\n");
            for (tag, bytes) in &candidates {
                fs::write(fixture.join(format!("{tag}.json")), bytes).unwrap();
                tags.push_str(&format!("{tag}\n"));
            }
            fs::write(fixture.join("tags"), tags).unwrap();
            let gh = bin.join("gh");
            fs::write(&gh, "#!/bin/sh\ncase \"$1 $2\" in\n'release list') /bin/cat \"$FIXTURE/tags\" ;;\n'release download') tag=$3; out=; while [ $# -gt 0 ]; do [ \"$1\" = --output ] && out=$2; shift; done; [ -f \"$FIXTURE/$tag.json\" ] || exit 1; /bin/cat \"$FIXTURE/$tag.json\" > \"$out\" ;;\n*) exit 2 ;;\nesac\n").unwrap();
            fs::set_permissions(&gh, fs::Permissions::from_mode(0o700)).unwrap();
            if !["/usr/bin/sha256sum", "/bin/sha256sum"]
                .iter()
                .any(|p| std::path::Path::new(p).exists())
            {
                let shim = bin.join("sha256sum");
                fs::write(&shim, "#!/bin/sh\nexec /usr/bin/shasum -a 256 \"$@\"\n").unwrap();
                fs::set_permissions(&shim, fs::Permissions::from_mode(0o700)).unwrap();
            }
            let output = Command::new("/bin/bash")
                .args(["-euo", "pipefail", "-c", script])
                .env_clear()
                .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
                .env("FIXTURE", &fixture)
                .env("RUNNER_TEMP", root.path())
                .env("GITHUB_STEP_SUMMARY", root.path().join("summary"))
                .env("GITHUB_REPOSITORY", "fixture/repository")
                .env("TAG", "v0.1.1")
                .env("INVENTORY_SHA256", &final_checksum)
                .output()
                .unwrap();
            assert_eq!(output.status.success(), allowed);
        }
    }
}

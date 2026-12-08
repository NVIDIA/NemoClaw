// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Final release promotion reuses qualified release-candidate evidence only
//! when the candidate commit, immutable image inventory, build/test inputs,
//! candidate CI run, and controller changes all satisfy the qualification
//! contract, while always building and freshly verifying final-version bundles.

use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Output},
};

const COMMIT: &str = "7b93b56dfe019213106c6a9d231055b8dec0a718";
const OTHER_COMMIT: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const IMAGE_SOURCE: &str = "2222222222222222222222222222222222222222";
const FINAL_TAG: &str = "v0.1.0";
const FINAL_VERSION: &str = "0.1.0";
const RC_TAG: &str = "v0.1.0-rc.10";
const EVALUATED_AT: &str = "2026-12-04T01:02:01Z";
const FRESH_COMPLETED_AT: &str = "2026-12-03T22:53:28Z";
const EXPIRED_COMPLETED_AT: &str = "2026-11-20T00:00:00Z";
const FUTURE_COMPLETED_AT: &str = "2026-12-05T00:00:00Z";

fn repository() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn build_tool() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_nemoclaw-build"))
}

fn report(output: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    )
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    nemoclaw_build::hex(&sha2::Sha256::digest(bytes))
}

fn install_sha256sum_shim(bin: &Path) {
    if !["/usr/bin/sha256sum", "/bin/sha256sum"]
        .iter()
        .any(|path| Path::new(path).exists())
    {
        let shim = bin.join("sha256sum");
        fs::write(&shim, "#!/bin/sh\nexec /usr/bin/shasum -a 256 \"$@\"\n").unwrap();
        fs::set_permissions(&shim, fs::Permissions::from_mode(0o700)).unwrap();
    }
}

fn write_executable(path: &Path, contents: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, contents).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

/// A realistic inventory.json covering release agents, ollama-proxy, and runtimes.
fn sample_inventory(hermes_amd64: &str, vllm_amd64: &str) -> Value {
    let entry = |name: &str, amd64: &str, arm64: &str| {
        json!({
            "name": name,
            "repository": format!("ghcr.io/nvidia/nemoclaw/v1/{name}"),
            "index_digest": format!("sha256:{}", sha256_hex(format!("{name}:{amd64}:{arm64}").as_bytes())),
            "manifests": {
                "manifests": [
                    {"digest": amd64, "platform": {"os": "linux", "architecture": "amd64"}},
                    {"digest": arm64, "platform": {"os": "linux", "architecture": "arm64"}}
                ]
            }
        })
    };
    json!([
        entry(
            "hermes",
            hermes_amd64,
            "sha256:1111111111111111111111111111111111111111111111111111111111111111"
        ),
        entry(
            "ollama-proxy",
            "sha256:2222222222222222222222222222222222222222222222222222222222222222",
            "sha256:3333333333333333333333333333333333333333333333333333333333333333"
        ),
        entry(
            "vllm",
            vllm_amd64,
            "sha256:4444444444444444444444444444444444444444444444444444444444444444"
        ),
        entry(
            "ollama",
            "sha256:5555555555555555555555555555555555555555555555555555555555555555",
            "sha256:6666666666666666666666666666666666666666666666666666666666666666"
        ),
        entry(
            "llama-cpp",
            "sha256:7777777777777777777777777777777777777777777777777777777777777777",
            "sha256:8888888888888888888888888888888888888888888888888888888888888888"
        )
    ])
}

const HERMES_AMD64: &str =
    "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HERMES_AMD64_ALT: &str =
    "sha256:abababababababababababababababababababababababababababababababab";
const VLLM_AMD64: &str = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const VLLM_AMD64_ALT: &str =
    "sha256:bcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbc";

/// Jobs produced by a full passing CI / Bundle run on an RC tag.
fn full_qualification_jobs() -> Vec<Value> {
    [
        "plan / Select checks",
        "linux_arm64 / Unit build and test",
        "linux_arm64 / Build bundle",
        "linux_arm64 / Contract tests 1 of 1",
        "linux_arm64 / Integration tests 1 of 3",
        "linux_arm64 / Integration tests 2 of 3",
        "linux_arm64 / Integration tests 3 of 3",
        "linux_arm64 / E2E / E2E Docker tests",
        "linux_arm64 / E2E / E2E Kubernetes (kind) tests",
        "linux_amd64 / Unit build and test",
        "linux_amd64 / Build bundle",
        "linux_amd64 / Contract tests 1 of 1",
        "linux_amd64 / Integration tests 1 of 3",
        "linux_amd64 / Integration tests 2 of 3",
        "linux_amd64 / Integration tests 3 of 3",
        "linux_amd64 / E2E / E2E Docker tests",
        "linux_amd64 / E2E / E2E Kubernetes (kind) tests",
        "linux_amd64 / E2E / E2E HCL docker-openclaw-nvidia",
        "linux_amd64 / E2E / E2E GPU (rtx-pro-6000) / Cases",
        "linux_amd64 / E2E / E2E GPU (rtx-pro-6000) / docker-openclaw-vllm",
        "darwin_arm64 / Unit build and test",
        "darwin_arm64 / Build bundle",
        "darwin_arm64 / Contract tests 1 of 1",
        "darwin_arm64 / Integration tests 1 of 3",
        "darwin_arm64 / Integration tests 2 of 3",
        "darwin_arm64 / Integration tests 3 of 3",
        "darwin_arm64 / Installer",
        "windows_amd64 / Unit build and test",
        "windows_amd64 / Build bundle",
        "windows_amd64 / Contract tests 1 of 1",
        "windows_amd64 / Integration tests 1 of 3",
        "windows_amd64 / Integration tests 2 of 3",
        "windows_amd64 / Integration tests 3 of 3",
        "windows_amd64 / E2E installer",
        "Test / linux_arm64",
        "Test / linux_amd64",
        "Test / darwin_arm64",
        "Test / windows_amd64",
    ]
    .into_iter()
    .map(|name| json!({ "name": name, "status": "completed", "conclusion": "success" }))
    .collect()
}

/// Jobs produced by a final-promotion CI / Bundle run that reused RC qualification.
fn promotion_final_jobs() -> Vec<Value> {
    [
        "plan / Select checks",
        "linux_arm64 / Build bundle",
        "linux_arm64 / Verify final bundle",
        "linux_amd64 / Build bundle",
        "linux_amd64 / Verify final bundle",
        "darwin_arm64 / Build bundle",
        "darwin_arm64 / Verify final bundle",
        "darwin_arm64 / Installer",
        "windows_amd64 / Build bundle",
        "windows_amd64 / Verify final bundle",
        "windows_amd64 / E2E installer",
        "Test / linux_arm64",
        "Test / linux_amd64",
        "Test / darwin_arm64",
        "Test / windows_amd64",
    ]
    .into_iter()
    .map(|name| json!({ "name": name, "status": "completed", "conclusion": "success" }))
    .collect()
}

fn ci_run(
    id: u64,
    branch: &str,
    sha: &str,
    event: &str,
    conclusion: &str,
    updated_at: &str,
) -> Value {
    json!({
        "id": id,
        "run_attempt": 2,
        "html_url": format!("https://github.com/NVIDIA/NemoClaw/actions/runs/{id}"),
        "event": event,
        "head_branch": branch,
        "head_sha": sha,
        "status": "completed",
        "conclusion": conclusion,
        "updated_at": updated_at,
    })
}

fn host_platform() -> &'static str {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "aarch64") => "linux_arm64",
        ("linux", "x86_64") => "linux_amd64",
        ("macos", "aarch64") => "darwin_arm64",
        ("macos", "x86_64") => "darwin_amd64",
        _ => panic!("unsupported test host"),
    }
}

/// Build a fake bundle directory with working shell scripts for nemoclaw and tofu.
fn fake_bundle(dir: &Path, version: &str, cli_reported_version: &str, include_all_providers: bool) {
    let platform = host_platform();
    let versions: Value =
        serde_json::from_str(&fs::read_to_string(repository().join("versions.json")).unwrap())
            .unwrap();
    let opentofu = versions["opentofu"].as_str().unwrap();
    let helm_version = versions["helmProvider"].as_str().unwrap();

    let mut files = BTreeMap::new();
    let mut add = |rel: String, content: &str, exec: bool| {
        let path = dir.join(&rel);
        if exec {
            write_executable(&path, content);
        } else {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(&path, content).unwrap();
        }
        files.insert(rel, sha256_hex(&fs::read(&path).unwrap()));
    };

    let nemoclaw_script = format!(
        r#"#!/bin/sh
set -eu
if [ "${{1:-}}" = "--version" ]; then
  echo "nemoclaw {cli_reported_version}"
  exit 0
fi
if [ "${{1:-}}" = "--bundle" ]; then
  shift 2
fi
if [ "${{1:-}}" = "compile" ]; then
  out=
  while [ $# -gt 0 ]; do
    if [ "$1" = "--output" ] || [ "$1" = "-o" ]; then out=$2; shift; fi
    shift
  done
  mkdir -p "$out"
  cat > "$out/versions.tf" <<'EOF'
terraform {{
  required_providers {{
    openshell = {{ source = "nvidia.github.io/nemoclaw/openshell", version = "= {version}" }}
  }}
}}
EOF
  exit 0
fi
echo "unexpected nemoclaw args: $*" >&2
exit 2
"#
    );
    add("bin/nemoclaw".into(), &nemoclaw_script, true);

    let schemas = if include_all_providers {
        json!({
            "format_version": "1.0",
            "provider_schemas": {
                "nvidia.github.io/nemoclaw/openshell": {"provider": {}},
                "nvidia.github.io/nemoclaw/fabric": {"provider": {}},
                "nvidia.github.io/nemoclaw/vllm": {"provider": {}},
                "nvidia.github.io/nemoclaw/ollama": {"provider": {}},
                "nvidia.github.io/nemoclaw/host": {"provider": {}}
            }
        })
    } else {
        json!({
            "format_version": "1.0",
            "provider_schemas": {
                "nvidia.github.io/nemoclaw/openshell": {"provider": {}}
            }
        })
    };
    let tofu_script = format!(
        r#"#!/bin/sh
set -eu
case "${{1:-}}" in
  init|validate) exit 0 ;;
  providers)
    if [ "${{2:-}}" = "schema" ] && [ "${{3:-}}" = "-json" ]; then
      printf '%s\n' '{}'
      exit 0
    fi ;;
esac
echo "unexpected tofu args: $*" >&2
exit 2
"#,
        schemas
    );
    add("libexec/tofu".into(), &tofu_script, true);

    for provider in ["openshell", "fabric", "vllm", "ollama", "host"] {
        if !include_all_providers && provider == "host" {
            continue;
        }
        add(
            format!(
                "providers/nvidia.github.io/nemoclaw/{provider}/{version}/{platform}/terraform-provider-{provider}_v{version}"
            ),
            "#!/bin/sh\nexit 0\n",
            true,
        );
    }
    add(
        format!(
            "providers/registry.opentofu.org/hashicorp/helm/{helm_version}/{platform}/terraform-provider-helm_v{helm_version}_x5"
        ),
        "#!/bin/sh\nexit 0\n",
        true,
    );
    add("licenses/helm-provider-LICENSE".into(), "MPL-2.0\n", false);
    add("schemas/nemoclaw.schema.json".into(), "{}\n", false);
    if cfg!(any(
        target_os = "linux",
        all(target_os = "macos", target_arch = "aarch64")
    )) {
        add("libexec/openshell".into(), "#!/bin/sh\nexit 0\n", true);
        add("licenses/openshell-LICENSE".into(), "Apache-2.0\n", false);
        add(
            "licenses/openshell-THIRD-PARTY-NOTICES".into(),
            "notices\n",
            false,
        );
    }

    let manifest = json!({
        "Version": version,
        "Rust": "1.100.0",
        "OpenTofu": opentofu,
        "Files": files,
    });
    fs::write(
        dir.join("manifest.json"),
        serde_json::to_vec_pretty(&manifest).unwrap(),
    )
    .unwrap();
}

#[test]
fn verify_bundle_accepts_a_valid_final_bundle_and_rejects_rc_mismatched_tampered_or_incomplete_ones()
 {
    let root = tempfile::tempdir().unwrap();
    let valid = root.path().join("valid");
    fake_bundle(&valid, FINAL_VERSION, FINAL_VERSION, true);

    let output = Command::new(build_tool())
        .args([
            "verify-bundle",
            "--bundle",
            valid.to_str().unwrap(),
            "--expected-version",
            FINAL_VERSION,
            "--require-release-build",
        ])
        .current_dir(repository())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "valid final bundle passes: {}",
        report(&output)
    );

    // Rejects RC-versioned bundle when a final release build is required.
    let rc_bundle = root.path().join("rc");
    fake_bundle(&rc_bundle, "0.1.0-rc.10", "0.1.0-rc.10", true);
    let output = Command::new(build_tool())
        .args([
            "verify-bundle",
            "--bundle",
            rc_bundle.to_str().unwrap(),
            "--expected-version",
            "0.1.0-rc.10",
            "--require-release-build",
        ])
        .current_dir(repository())
        .output()
        .unwrap();
    assert!(
        !output.status.success(),
        "RC version must fail --require-release-build"
    );

    // Rejects CLI --version disagreeing with manifest version.
    let wrong_cli = root.path().join("wrong-cli");
    fake_bundle(&wrong_cli, FINAL_VERSION, "0.1.0-rc.10", true);
    let output = Command::new(build_tool())
        .args([
            "verify-bundle",
            "--bundle",
            wrong_cli.to_str().unwrap(),
            "--expected-version",
            FINAL_VERSION,
            "--require-release-build",
        ])
        .current_dir(repository())
        .output()
        .unwrap();
    assert!(
        !output.status.success(),
        "mismatched nemoclaw --version must fail"
    );

    // Rejects tampered file bytes.
    let tampered = root.path().join("tampered");
    fake_bundle(&tampered, FINAL_VERSION, FINAL_VERSION, true);
    fs::write(
        tampered.join("schemas/nemoclaw.schema.json"),
        "{\"tampered\":true}\n",
    )
    .unwrap();
    let output = Command::new(build_tool())
        .args([
            "verify-bundle",
            "--bundle",
            tampered.to_str().unwrap(),
            "--expected-version",
            FINAL_VERSION,
            "--require-release-build",
        ])
        .current_dir(repository())
        .output()
        .unwrap();
    assert!(!output.status.success(), "tampered bundle file must fail");

    // Rejects missing provider binary/schema.
    let missing_provider = root.path().join("missing-provider");
    fake_bundle(&missing_provider, FINAL_VERSION, FINAL_VERSION, false);
    let output = Command::new(build_tool())
        .args([
            "verify-bundle",
            "--bundle",
            missing_provider.to_str().unwrap(),
            "--expected-version",
            FINAL_VERSION,
            "--require-release-build",
        ])
        .current_dir(repository())
        .output()
        .unwrap();
    assert!(!output.status.success(), "missing provider must fail");
}

#[test]
fn find_cli_bundles_reports_qualification_mode_and_refuses_expired_qualification_evidence() {
    let root = tempfile::tempdir().unwrap();
    let bin = root.path().join("bin");
    let data = root.path().join("github");
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir_all(data.join("13")).unwrap();

    let fake_gh = r#"#!/bin/sh
set -eu
filter=
branch=
endpoint=
command=$1
shift
while [ $# -gt 0 ]; do
  case "$1" in
    --jq) filter=$2; shift ;;
    --branch) branch=$2; shift ;;
    --repo | --workflow | --commit | --json) shift ;;
    --*) ;;
    *) endpoint="$endpoint $1" ;;
  esac
  shift
done
case "$command$endpoint" in
  "run list")
    jq --arg branch "$branch" '[.[] | select($branch == "" or .headBranch == $branch)]' "$FAKE_GITHUB/runs.json" | jq -r "$filter" ;;
  api\ repos/NVIDIA/NemoClaw/actions/runs/*/artifacts*)
    run=$(printf '%s\n' "$endpoint" | sed -n 's|.*actions/runs/\([0-9]*\)/artifacts.*|\1|p')
    jq -r "$filter" "$FAKE_GITHUB/$run/artifacts.json" ;;
  api\ repos/NVIDIA/NemoClaw/actions/runs/*)
    run=${endpoint##*/}
    jq --argjson run "$run" '.[] | select(.databaseId == $run) | {status: "completed", conclusion}' "$FAKE_GITHUB/runs.json" | jq -r "$filter" ;;
  *) echo "unexpected gh $command$endpoint" >&2; exit 2 ;;
esac
"#;
    write_executable(&bin.join("gh"), fake_gh);
    fs::write(
        data.join("runs.json"),
        json!([{
            "databaseId": 13,
            "event": "push",
            "headBranch": FINAL_TAG,
            "conclusion": "success",
            "url": "https://github.com/NVIDIA/NemoClaw/actions/runs/13"
        }])
        .to_string(),
    )
    .unwrap();

    let run_find = |artifacts: Value| -> (Output, BTreeMap<String, String>) {
        fs::write(
            data.join("13/artifacts.json"),
            json!({ "total_count": artifacts.as_array().unwrap().len(), "artifacts": artifacts })
                .to_string(),
        )
        .unwrap();
        let output_file = root.path().join("github-output");
        let _ = fs::remove_file(&output_file);
        let output = Command::new("/bin/bash")
            .args(["--noprofile", "--norc", "-e"])
            .arg(repository().join(".github/scripts/find-cli-bundles.sh"))
            .env_clear()
            .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
            .env("FAKE_GITHUB", &data)
            .env("GITHUB_OUTPUT", &output_file)
            .env("GITHUB_REPOSITORY", "NVIDIA/NemoClaw")
            .env("GITHUB_SHA", COMMIT)
            .env("GITHUB_REF_NAME", FINAL_TAG)
            .env("GH_TOKEN", "token")
            .output()
            .unwrap();
        let map = fs::read_to_string(&output_file)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| line.split_once('='))
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
            .collect();
        (output, map)
    };

    let base_bundles = || {
        vec![
            json!({"id": 101, "name": format!("bundle-linux_arm64-{COMMIT}-1"), "expired": false}),
            json!({"id": 102, "name": format!("bundle-linux_amd64-{COMMIT}-1"), "expired": false}),
            json!({"id": 103, "name": format!("bundle-darwin_arm64-{COMMIT}-1"), "expired": false}),
            json!({"id": 104, "name": format!("bundle-windows_amd64-{COMMIT}-1"), "expired": false}),
        ]
    };

    // Full run (no qualification-evidence artifact).
    let (out, values) = run_find(Value::Array(base_bundles()));
    assert!(out.status.success(), "{}", report(&out));
    assert_eq!(
        values.get("qualification_mode").map(String::as_str),
        Some("full")
    );
    assert_eq!(
        values.get("qualification_evidence").map(String::as_str),
        Some("")
    );

    // Reused run (picks latest non-expired qualification-evidence attempt).
    let mut reused = base_bundles();
    reused.push(
        json!({"id": 201, "name": format!("qualification-evidence-{COMMIT}-1"), "expired": false}),
    );
    reused.push(
        json!({"id": 202, "name": format!("qualification-evidence-{COMMIT}-2"), "expired": false}),
    );
    let (out, values) = run_find(Value::Array(reused));
    assert!(out.status.success(), "{}", report(&out));
    assert_eq!(
        values.get("qualification_mode").map(String::as_str),
        Some("reused")
    );
    assert_eq!(
        values.get("qualification_evidence").map(String::as_str),
        Some("202")
    );

    // Expired qualification-evidence artifact fails clearly.
    let mut expired = base_bundles();
    expired.push(
        json!({"id": 203, "name": format!("qualification-evidence-{COMMIT}-1"), "expired": true}),
    );
    let (out, _) = run_find(Value::Array(expired));
    let log = report(&out);
    assert!(
        !out.status.success(),
        "expired qualification evidence must fail: {log}"
    );
    assert!(
        log.contains("qualification-evidence") && log.contains("expired"),
        "{log}"
    );
}

#[test]
fn release_qualification_reuses_valid_rc_and_refuses_missing_expired_failed_or_mismatched_evidence()
{
    let root = tempfile::tempdir().unwrap();
    let write_json = |name: &str, value: &Value| -> PathBuf {
        let path = root.path().join(name);
        fs::write(&path, serde_json::to_vec_pretty(value).unwrap()).unwrap();
        path
    };

    let inv = sample_inventory(HERMES_AMD64, VLLM_AMD64);
    let inv_changed_agent = sample_inventory(HERMES_AMD64_ALT, VLLM_AMD64);
    let inv_changed_runtime = sample_inventory(HERMES_AMD64, VLLM_AMD64_ALT);
    let inv_path = write_json("candidate-inventory.json", &inv);
    let final_inv_path = write_json("final-inventory.json", &inv);
    let final_inv_changed_runtime_path =
        write_json("final-inventory-changed.json", &inv_changed_runtime);

    let ci_digests = json!({
        "hermes": {
            "amd64": HERMES_AMD64,
            "arm64": "sha256:1111111111111111111111111111111111111111111111111111111111111111"
        },
        "ollama-proxy": {
            "amd64": "sha256:2222222222222222222222222222222222222222222222222222222222222222",
            "arm64": "sha256:3333333333333333333333333333333333333333333333333333333333333333"
        }
    });
    let ci_digests_mismatched = json!({
        "hermes": {
            "amd64": HERMES_AMD64_ALT,
            "arm64": "sha256:1111111111111111111111111111111111111111111111111111111111111111"
        },
        "ollama-proxy": {
            "amd64": "sha256:2222222222222222222222222222222222222222222222222222222222222222",
            "arm64": "sha256:3333333333333333333333333333333333333333333333333333333333333333"
        }
    });

    let run_plan = |input: Value| -> Value {
        let input_path = write_json("plan-input.json", &input);
        let evidence_path = root.path().join("evidence.json");
        let _ = fs::remove_file(&evidence_path);
        let output = Command::new(build_tool())
            .args([
                "release-qualification",
                "plan",
                "--input",
                input_path.to_str().unwrap(),
                "--evidence-output",
                evidence_path.to_str().unwrap(),
            ])
            .current_dir(repository())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "plan command failed: {}",
            report(&output)
        );
        serde_json::from_slice(&output.stdout).unwrap()
    };

    let base_candidate = || {
        json!({
            "tag": RC_TAG,
            "commit": COMMIT,
            "is_prerelease": true,
            "inventory_path": inv_path,
            "ci_run": ci_run(47211321736, RC_TAG, COMMIT, "push", "success", FRESH_COMPLETED_AT),
            "ci_jobs": full_qualification_jobs(),
        })
    };

    let base_plan_input = |candidates: Vec<Value>, controller_changed: Vec<&str>| {
        json!({
            "final_tag": FINAL_TAG,
            "candidate_commit": COMMIT,
            "controller_revision": OTHER_COMMIT,
            "candidate_is_ancestor": true,
            "controller_changed_paths": controller_changed,
            "image_source_commit": IMAGE_SOURCE,
            "images_rebuild_required": false,
            "observed_ci_digests": ci_digests,
            "evaluated_at": EVALUATED_AT,
            "max_age_hours": 168,
            "candidates": candidates,
        })
    };

    // 1. Happy path with compatible controller policy + release-controller changes.
    let plan = run_plan(base_plan_input(
        vec![base_candidate()],
        vec![
            ".github/security/v1-vulnerability-exceptions.json",
            ".github/workflows/release.yml",
            "docs/changelog/overview.md",
        ],
    ));
    assert_eq!(plan["reuse"], true, "{plan:#}");
    assert_eq!(plan["mode"], "promotion");
    let evidence = plan["evidence"].clone();
    assert_eq!(evidence["candidate_tag"], RC_TAG);
    assert_eq!(evidence["candidate_commit"], COMMIT);
    assert_eq!(evidence["controller_revision"], OTHER_COMMIT);
    assert_eq!(evidence["controller_change_status"], "compatible");
    let evidence_path = write_json("valid-evidence.json", &evidence);

    // 2. Plan refuses / requalifies on every invalid input.
    let mut wrong_commit = base_candidate();
    wrong_commit["commit"] = json!(OTHER_COMMIT);
    let mut wrong_version = base_candidate();
    wrong_version["tag"] = json!("v0.1.1-rc.1");
    let mut non_push = base_candidate();
    non_push["ci_run"]["event"] = json!("workflow_dispatch");
    let mut failed_run = base_candidate();
    failed_run["ci_run"]["conclusion"] = json!("failure");
    let mut expired_run = base_candidate();
    expired_run["ci_run"]["updated_at"] = json!(EXPIRED_COMPLETED_AT);
    let mut future_run = base_candidate();
    future_run["ci_run"]["updated_at"] = json!(FUTURE_COMPLETED_AT);
    let mut skipped_kind = base_candidate();
    for job in skipped_kind["ci_jobs"].as_array_mut().unwrap() {
        if job["name"] == "linux_amd64 / E2E / E2E Kubernetes (kind) tests" {
            job["conclusion"] = json!("skipped");
        }
    }
    let mut missing_inventory = base_candidate();
    missing_inventory["inventory_path"] = json!(root.path().join("does-not-exist.json"));
    let mut wrong_inventory = base_candidate();
    wrong_inventory["inventory_path"] = json!(write_json("wrong-inv.json", &inv_changed_agent));

    for (label, input) in [
        ("no candidates", base_plan_input(vec![], vec![])),
        ("wrong commit", base_plan_input(vec![wrong_commit], vec![])),
        (
            "wrong version",
            base_plan_input(vec![wrong_version], vec![]),
        ),
        ("non-push event", base_plan_input(vec![non_push], vec![])),
        ("failed run", base_plan_input(vec![failed_run], vec![])),
        ("expired run", base_plan_input(vec![expired_run], vec![])),
        (
            "future timestamp",
            base_plan_input(vec![future_run], vec![]),
        ),
        (
            "skipped kind job",
            base_plan_input(vec![skipped_kind], vec![]),
        ),
        (
            "missing inventory",
            base_plan_input(vec![missing_inventory], vec![]),
        ),
        (
            "mismatched inventory vs v1-ci",
            base_plan_input(vec![wrong_inventory], vec![]),
        ),
        ("images rebuild required", {
            let mut i = base_plan_input(vec![base_candidate()], vec![]);
            i["images_rebuild_required"] = json!(true);
            i
        }),
        ("observed v1-ci digest drift", {
            let mut i = base_plan_input(vec![base_candidate()], vec![]);
            i["observed_ci_digests"] = ci_digests_mismatched.clone();
            i
        }),
        (
            "invalidating controller packaging change",
            base_plan_input(
                vec![base_candidate()],
                vec!["tools/release/windows-installer.rs"],
            ),
        ),
        ("candidate not ancestor of controller", {
            let mut i = base_plan_input(vec![base_candidate()], vec![]);
            i["candidate_is_ancestor"] = json!(false);
            i
        }),
        ("non-final tag never reuses", {
            let mut i = base_plan_input(vec![base_candidate()], vec![]);
            i["final_tag"] = json!(RC_TAG);
            i
        }),
    ] {
        let result = run_plan(input);
        assert_eq!(
            result["reuse"], false,
            "{label} must refuse reuse: {result:#}"
        );
        assert_eq!(result["mode"], "full", "{label} must fall back to full");
    }

    // 3. Trusted controller verification (`verify` and `verify-full`).
    let run_verify = |input: Value| -> Output {
        let path = write_json("verify-input.json", &input);
        Command::new(build_tool())
            .args([
                "release-qualification",
                "verify",
                "--input",
                path.to_str().unwrap(),
            ])
            .current_dir(repository())
            .output()
            .unwrap()
    };

    let base_verify_input = || {
        json!({
            "evidence_path": evidence_path,
            "final_tag": FINAL_TAG,
            "candidate_commit": COMMIT,
            "controller_revision": OTHER_COMMIT,
            "controller_policy_sha256": sha256_hex(b"policy"),
            "candidate_is_ancestor": true,
            "controller_changed_paths": [".github/security/v1-vulnerability-exceptions.json"],
            "candidate_tag_commit": COMMIT,
            "final_inventory_path": final_inv_path,
            "candidate_inventory_path": inv_path,
            "candidate_ci_run": ci_run(47211321736, RC_TAG, COMMIT, "push", "success", FRESH_COMPLETED_AT),
            "candidate_ci_jobs": full_qualification_jobs(),
            "final_ci_run": ci_run(47240147969, FINAL_TAG, COMMIT, "push", "success", EVALUATED_AT),
            "final_ci_jobs": promotion_final_jobs(),
            "evaluated_at": EVALUATED_AT,
            "max_age_hours": 168,
        })
    };

    let out = run_verify(base_verify_input());
    assert!(
        out.status.success(),
        "valid promotion verifies: {}",
        report(&out)
    );

    // Tampered / mismatched / expired / unverified final-artifact cases all fail.
    for (label, mutate) in [
        (
            "final runtime digest mismatch",
            Box::new(|v: &mut Value| {
                v["final_inventory_path"] = json!(final_inv_changed_runtime_path);
            }) as Box<dyn Fn(&mut Value)>,
        ),
        (
            "candidate expired at verify time",
            Box::new(|v: &mut Value| {
                v["candidate_ci_run"]["updated_at"] = json!(EXPIRED_COMPLETED_AT);
            }),
        ),
        (
            "missing final artifact verification job",
            Box::new(|v: &mut Value| {
                for job in v["final_ci_jobs"].as_array_mut().unwrap() {
                    if job["name"] == "linux_amd64 / Verify final bundle" {
                        job["conclusion"] = json!("skipped");
                    }
                }
            }),
        ),
        (
            "missing final windows installer check",
            Box::new(|v: &mut Value| {
                for job in v["final_ci_jobs"].as_array_mut().unwrap() {
                    if job["name"] == "windows_amd64 / E2E installer" {
                        job["conclusion"] = json!("skipped");
                    }
                }
            }),
        ),
        (
            "invalidating controller packaging change",
            Box::new(|v: &mut Value| {
                v["controller_changed_paths"] =
                    json!(["tools/release/windows-installer/NemoClaw.wxs"]);
            }),
        ),
        (
            "tampered build_test_inputs_sha256",
            Box::new(|v: &mut Value| {
                let mut tampered = evidence.clone();
                tampered["build_test_inputs_sha256"] = json!("0".repeat(64));
                let tampered_path = write_json("tampered-evidence.json", &tampered);
                v["evidence_path"] = json!(tampered_path);
            }),
        ),
    ] {
        let mut input = base_verify_input();
        mutate(&mut input);
        let out = run_verify(input);
        assert!(
            !out.status.success(),
            "{label} must fail verification: {}",
            report(&out)
        );
    }

    // verify-full accepts full qualification + final bundle verification and rejects skipped qualification.
    let mut full_final_jobs = full_qualification_jobs();
    for platform in [
        "linux_arm64",
        "linux_amd64",
        "darwin_arm64",
        "windows_amd64",
    ] {
        full_final_jobs.push(json!({
            "name": format!("{platform} / Verify final bundle"),
            "status": "completed",
            "conclusion": "success"
        }));
    }
    let full_input = write_json(
        "verify-full-ok.json",
        &json!({
            "final_tag": FINAL_TAG,
            "candidate_commit": COMMIT,
            "final_ci_run": ci_run(47240147969, FINAL_TAG, COMMIT, "push", "success", EVALUATED_AT),
            "final_ci_jobs": full_final_jobs,
        }),
    );
    let out = Command::new(build_tool())
        .args([
            "release-qualification",
            "verify-full",
            "--input",
            full_input.to_str().unwrap(),
        ])
        .current_dir(repository())
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "full final run verifies: {}",
        report(&out)
    );

    let skipped_full_input = write_json(
        "verify-full-bad.json",
        &json!({
            "final_tag": FINAL_TAG,
            "candidate_commit": COMMIT,
            "final_ci_run": ci_run(47240147969, FINAL_TAG, COMMIT, "push", "success", EVALUATED_AT),
            "final_ci_jobs": promotion_final_jobs(),
        }),
    );
    let out = Command::new(build_tool())
        .args([
            "release-qualification",
            "verify-full",
            "--input",
            skipped_full_input.to_str().unwrap(),
        ])
        .current_dir(repository())
        .output()
        .unwrap();
    assert!(
        !out.status.success(),
        "reduced run without reused evidence must fail verify-full"
    );
}

#[test]
fn plan_and_verify_scripts_run_end_to_end_against_fake_tools() {
    let root = tempfile::tempdir().unwrap();
    let bin = root.path().join("bin");
    let fixture = root.path().join("fixture");
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir_all(&fixture).unwrap();
    install_sha256sum_shim(&bin);

    let inv = sample_inventory(HERMES_AMD64, VLLM_AMD64);
    fs::write(
        fixture.join("candidate-inventory.json"),
        serde_json::to_vec(&inv).unwrap(),
    )
    .unwrap();
    fs::write(
        fixture.join("final-inventory.json"),
        serde_json::to_vec(&inv).unwrap(),
    )
    .unwrap();
    fs::write(
        fixture.join("rc-run.json"),
        ci_run(
            47211321736,
            RC_TAG,
            COMMIT,
            "push",
            "success",
            FRESH_COMPLETED_AT,
        )
        .to_string(),
    )
    .unwrap();
    fs::write(
        fixture.join("rc-jobs.json"),
        json!({ "jobs": full_qualification_jobs() }).to_string(),
    )
    .unwrap();
    fs::write(
        fixture.join("final-run.json"),
        ci_run(
            47240147969,
            FINAL_TAG,
            COMMIT,
            "push",
            "success",
            EVALUATED_AT,
        )
        .to_string(),
    )
    .unwrap();
    fs::write(
        fixture.join("final-jobs.json"),
        json!({ "jobs": promotion_final_jobs() }).to_string(),
    )
    .unwrap();

    // Fake git, docker, gh, cargo for plan-release-qualification.sh and verify-release-qualification.sh.
    write_executable(
        &bin.join("cargo"),
        "#!/bin/sh\nwhile [ \"$1\" != -- ]; do shift; done\nshift\nexec \"$BUILD_TOOL\" \"$@\"\n",
    );
    write_executable(
        &bin.join("git"),
        &format!(
            r#"#!/bin/sh
set -eu
case "$*" in
  "fetch --no-tags --quiet origin v1") exit 0 ;;
  "tag --points-at {COMMIT} --list {FINAL_TAG}-rc.*") printf '%s\n' "{RC_TAG}" ;;
  "rev-parse --verify refs/tags/{RC_TAG}^{{commit}}"|"rev-parse {RC_TAG}^{{commit}}") printf '%s\n' "{COMMIT}" ;;
  "rev-parse origin/v1"|"rev-parse HEAD") printf '%s\n' "{OTHER_COMMIT}" ;;
  "merge-base --is-ancestor {COMMIT} {OTHER_COMMIT}"|"merge-base --is-ancestor {COMMIT} HEAD") exit 0 ;;
  "diff --name-only {COMMIT}..{OTHER_COMMIT}"|"diff --name-only {COMMIT}..HEAD") printf '%s\n' ".github/security/v1-vulnerability-exceptions.json" ;;
  "rev-list --first-parent --max-count=200 {COMMIT}") printf '%s\n' "{IMAGE_SOURCE}" ;;
  *) exec /usr/bin/git "$@" ;;
esac
"#
        ),
    );
    write_executable(
        &bin.join("docker"),
        &format!(
            r#"#!/bin/sh
set -eu
case "$1" in
  login) cat > /dev/null; exit 0 ;;
  logout) exit 0 ;;
  buildx)
    if [ "$2" = "bake" ] && [ "$3" = "--print" ] && [ "$4" = "release-agents" ]; then
      printf '%s\n' '{{"target":{{"hermes":{{}}}}}}'
      exit 0
    fi
    if [ "$2" = "imagetools" ] && [ "$3" = "inspect" ]; then
      ref=$4
      case "$ref" in
        *:hermes-{IMAGE_SOURCE}-amd64) printf '%s\n' "{HERMES_AMD64}" ;;
        *:hermes-{IMAGE_SOURCE}-arm64) printf '%s\n' "sha256:1111111111111111111111111111111111111111111111111111111111111111" ;;
        *:ollama-proxy-{IMAGE_SOURCE}-amd64) printf '%s\n' "sha256:2222222222222222222222222222222222222222222222222222222222222222" ;;
        *:ollama-proxy-{IMAGE_SOURCE}-arm64) printf '%s\n' "sha256:3333333333333333333333333333333333333333333333333333333333333333" ;;
        *) exit 1 ;;
      esac
      exit 0
    fi ;;
esac
echo "unexpected docker $*" >&2
exit 2
"#
        ),
    );
    write_executable(
        &bin.join("gh"),
        &format!(
            r#"#!/bin/sh
set -eu
if [ "$1 $2" = "release view" ]; then
  printf '%s\n' "true"
  exit 0
fi
if [ "$1 $2" = "release download" ]; then
  tag=$3; out=
  while [ $# -gt 0 ]; do [ "$1" = "--output" ] && out=$2; shift; done
  if [ "$tag" = "{RC_TAG}" ]; then cp "$FIXTURE/candidate-inventory.json" "$out"; exit 0; fi
  if [ "$tag" = "{FINAL_TAG}" ]; then cp "$FIXTURE/final-inventory.json" "$out"; exit 0; fi
  exit 1
fi
if [ "$1 $2" = "run list" ]; then
  jq -r '[.]' "$FIXTURE/rc-run.json" | jq -r '.[0].id'
  exit 0
fi
if [ "$1" = "api" ]; then
  endpoint=
  filter=
  slurp=false
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --jq) filter=$2; shift ;;
      --slurp) slurp=true ;;
      --paginate) ;;
      *) endpoint=$1 ;;
    esac
    shift
  done
  jq_args="-r"
  if [ "$slurp" = true ]; then jq_args="-rs"; fi
  case "$endpoint" in
    repos/NVIDIA/NemoClaw/actions/runs/47211321736/jobs*)
      if [ -n "$filter" ]; then jq $jq_args "$filter" "$FIXTURE/rc-jobs.json"; else cat "$FIXTURE/rc-jobs.json"; fi ;;
    repos/NVIDIA/NemoClaw/actions/runs/47211321736)
      cat "$FIXTURE/rc-run.json" ;;
    repos/NVIDIA/NemoClaw/actions/runs/47240147969/jobs*)
      if [ -n "$filter" ]; then jq $jq_args "$filter" "$FIXTURE/final-jobs.json"; else cat "$FIXTURE/final-jobs.json"; fi ;;
    repos/NVIDIA/NemoClaw/actions/runs/47240147969)
      cat "$FIXTURE/final-run.json" ;;
    repos/NVIDIA/NemoClaw/actions/workflows/rust.yml/runs*)
      printf '%s\n' "{{\"workflow_runs\":[$(cat "$FIXTURE/rc-run.json")]}}" ;;
    *) echo "unexpected gh api $endpoint" >&2; exit 2 ;;
  esac
  exit 0
fi
echo "unexpected gh $*" >&2
exit 2
"#
        ),
    );
    // Override `nemoclaw-build changes images` inside fake cargo so it reports images=false cleanly.
    write_executable(
        &bin.join("cargo"),
        r#"#!/bin/sh
set -eu
while [ "$1" != -- ]; do shift; done
shift
if [ "$1 $2" = "changes images" ]; then
  echo "images=false"
  exit 0
fi
exec "$BUILD_TOOL" "$@"
"#,
    );

    let output_file = root.path().join("plan.out");
    let summary_file = root.path().join("summary.md");
    let evidence_out = root.path().join("qualification-evidence.json");
    let plan_out = Command::new("/bin/bash")
        .args(["--noprofile", "--norc", "-euo", "pipefail"])
        .arg(repository().join(".github/scripts/plan-release-qualification.sh"))
        .env_clear()
        .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
        .env("BUILD_TOOL", build_tool())
        .env("FIXTURE", &fixture)
        .env("RUNNER_TEMP", root.path())
        .env("GITHUB_OUTPUT", &output_file)
        .env("GITHUB_STEP_SUMMARY", &summary_file)
        .env("GITHUB_REPOSITORY", "NVIDIA/NemoClaw")
        .env("GITHUB_ACTOR", "releaser")
        .env("GITHUB_SHA", COMMIT)
        .env("GITHUB_REF_NAME", FINAL_TAG)
        .env("GH_TOKEN", "token")
        .env("QUALIFICATION_EVIDENCE_OUT", &evidence_out)
        .env("QUALIFICATION_EVALUATED_AT", EVALUATED_AT)
        .current_dir(repository())
        .output()
        .unwrap();
    assert!(
        plan_out.status.success(),
        "plan script failed: {}",
        report(&plan_out)
    );
    let outputs: BTreeMap<String, String> = fs::read_to_string(&output_file)
        .unwrap()
        .lines()
        .filter_map(|line| line.split_once('='))
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
    assert_eq!(
        outputs.get("qualification_reuse").map(String::as_str),
        Some("true")
    );
    assert_eq!(outputs.get("unit").map(String::as_str), Some("false"));
    assert_eq!(outputs.get("bundle").map(String::as_str), Some("true"));
    assert_eq!(outputs.get("lifecycle").map(String::as_str), Some("false"));
    assert_eq!(outputs.get("live").map(String::as_str), Some("false"));
    assert_eq!(outputs.get("installer").map(String::as_str), Some("true"));
    assert_eq!(
        outputs.get("verify_bundle").map(String::as_str),
        Some("true")
    );
    assert!(evidence_out.is_file(), "evidence file was written");

    // Now run verify-release-qualification.sh under the trusted controller with that evidence.
    let final_inv_sha = sha256_hex(&fs::read(fixture.join("final-inventory.json")).unwrap());
    let verify_out = Command::new("/bin/bash")
        .args(["--noprofile", "--norc", "-euo", "pipefail"])
        .arg(repository().join(".github/scripts/verify-release-qualification.sh"))
        .env_clear()
        .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
        .env("BUILD_TOOL", build_tool())
        .env("FIXTURE", &fixture)
        .env("RUNNER_TEMP", root.path())
        .env("GITHUB_STEP_SUMMARY", &summary_file)
        .env("GITHUB_REPOSITORY", "NVIDIA/NemoClaw")
        .env("TAG", FINAL_TAG)
        .env("CANDIDATE_REVISION", COMMIT)
        .env("CONTROLLER_REVISION", OTHER_COMMIT)
        .env("POLICY_SHA256", sha256_hex(b"policy"))
        .env("INVENTORY_SHA256", &final_inv_sha)
        .env("FINAL_CI_RUN", "47240147969")
        .env("QUALIFICATION_MODE", "reused")
        .env("QUALIFICATION_EVIDENCE_FILE", &evidence_out)
        .env("QUALIFICATION_EVALUATED_AT", EVALUATED_AT)
        .env("GH_TOKEN", "token")
        .current_dir(repository())
        .output()
        .unwrap();
    assert!(
        verify_out.status.success(),
        "verify script failed: {}",
        report(&verify_out)
    );

    // Refusal path 1: plan-release-qualification.sh falls back to full qualification when RC is expired.
    let expired_out_file = root.path().join("plan-expired.out");
    let expired_plan = Command::new("/bin/bash")
        .args(["--noprofile", "--norc", "-euo", "pipefail"])
        .arg(repository().join(".github/scripts/plan-release-qualification.sh"))
        .env_clear()
        .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
        .env("BUILD_TOOL", build_tool())
        .env("FIXTURE", &fixture)
        .env("RUNNER_TEMP", root.path())
        .env("GITHUB_OUTPUT", &expired_out_file)
        .env("GITHUB_STEP_SUMMARY", &summary_file)
        .env("GITHUB_REPOSITORY", "NVIDIA/NemoClaw")
        .env("GITHUB_ACTOR", "releaser")
        .env("GITHUB_SHA", COMMIT)
        .env("GITHUB_REF_NAME", FINAL_TAG)
        .env("GH_TOKEN", "token")
        .env(
            "QUALIFICATION_EVIDENCE_OUT",
            root.path().join("unused.json"),
        )
        .env("QUALIFICATION_EVALUATED_AT", "2026-12-20T00:00:00Z")
        .current_dir(repository())
        .output()
        .unwrap();
    assert!(expired_plan.status.success(), "{}", report(&expired_plan));
    let expired_outputs: BTreeMap<String, String> = fs::read_to_string(&expired_out_file)
        .unwrap()
        .lines()
        .filter_map(|line| line.split_once('='))
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
    assert_eq!(
        expired_outputs
            .get("qualification_reuse")
            .map(String::as_str),
        Some("false")
    );
    assert_eq!(
        expired_outputs.get("unit").map(String::as_str),
        Some("true")
    );
    assert_eq!(
        expired_outputs.get("live").map(String::as_str),
        Some("true")
    );

    // Refusal path 2: verify-release-qualification.sh refuses tampered inventory digest or expired RC.
    let bad_verify = Command::new("/bin/bash")
        .args(["--noprofile", "--norc", "-euo", "pipefail"])
        .arg(repository().join(".github/scripts/verify-release-qualification.sh"))
        .env_clear()
        .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
        .env("BUILD_TOOL", build_tool())
        .env("FIXTURE", &fixture)
        .env("RUNNER_TEMP", root.path())
        .env("GITHUB_STEP_SUMMARY", &summary_file)
        .env("GITHUB_REPOSITORY", "NVIDIA/NemoClaw")
        .env("TAG", FINAL_TAG)
        .env("CANDIDATE_REVISION", COMMIT)
        .env("CONTROLLER_REVISION", OTHER_COMMIT)
        .env("POLICY_SHA256", sha256_hex(b"policy"))
        .env("INVENTORY_SHA256", "0".repeat(64))
        .env("FINAL_CI_RUN", "47240147969")
        .env("QUALIFICATION_MODE", "reused")
        .env("QUALIFICATION_EVIDENCE_FILE", &evidence_out)
        .env("QUALIFICATION_EVALUATED_AT", EVALUATED_AT)
        .env("GH_TOKEN", "token")
        .current_dir(repository())
        .output()
        .unwrap();
    assert!(
        !bad_verify.status.success(),
        "mismatched inventory digest must fail verify script"
    );
}

#[test]
fn bundle_platform_workflow_runs_only_final_bundle_verification_and_installers_when_reusing_qualification()
 {
    let workflow: Value = serde_saphyr::from_str(include_str!(
        "../../../.github/workflows/bundle-platform.yml"
    ))
    .unwrap();
    let jobs = workflow["jobs"].as_object().unwrap();

    for (platform, split_bundle, expected_ran) in [
        (
            "linux_arm64",
            false,
            BTreeSet::from(["bundle", "verify-bundle"]),
        ),
        (
            "linux_amd64",
            false,
            BTreeSet::from(["bundle", "verify-bundle"]),
        ),
        (
            "darwin_arm64",
            false,
            BTreeSet::from(["bundle", "verify-bundle", "installer"]),
        ),
        (
            "windows_amd64",
            true,
            BTreeSet::from([
                "bundle-part",
                "bundle",
                "verify-bundle",
                "windows-installer",
            ]),
        ),
    ] {
        let mut inputs = BTreeMap::new();
        inputs.insert("platform", Value::String(platform.into()));
        inputs.insert("unit", Value::Bool(false));
        inputs.insert("bundle", Value::Bool(true));
        inputs.insert("lifecycle", Value::Bool(false));
        inputs.insert("e2e", Value::Bool(false));
        inputs.insert("live-suites", Value::Bool(false));
        inputs.insert("hcl", Value::Bool(false));
        inputs.insert("hcl-gpu", Value::Bool(false));
        inputs.insert("split-bundle", Value::Bool(split_bundle));
        inputs.insert("installer", Value::Bool(true));
        inputs.insert("verify-bundle", Value::Bool(true));
        inputs.insert("live-images-commit", Value::String(String::new()));

        let ran = evaluate_bundle_platform(jobs, &inputs);
        assert_eq!(
            ran, expected_ran,
            "{platform} under qualification reuse ran unexpected jobs: {ran:?}"
        );
    }

    // Full qualification (RC tag): unit=true, bundle=true, lifecycle=true, e2e=true on Linux,
    // installer=true, verify-bundle=false.
    let mut linux_full = BTreeMap::new();
    linux_full.insert("platform", Value::String("linux_amd64".into()));
    linux_full.insert("unit", Value::Bool(true));
    linux_full.insert("bundle", Value::Bool(true));
    linux_full.insert("lifecycle", Value::Bool(true));
    linux_full.insert("e2e", Value::Bool(true));
    linux_full.insert("live-suites", Value::Bool(true));
    linux_full.insert("hcl", Value::Bool(true));
    linux_full.insert("hcl-gpu", Value::Bool(true));
    linux_full.insert("split-bundle", Value::Bool(false));
    linux_full.insert("installer", Value::Bool(true));
    linux_full.insert("verify-bundle", Value::Bool(false));
    linux_full.insert("live-images-commit", Value::String(String::new()));
    let ran = evaluate_bundle_platform(jobs, &linux_full);
    assert!(ran.contains("build") && ran.contains("tests") && ran.contains("e2e"));
    assert!(!ran.contains("verify-bundle"));
}

/// Evaluate job `if:` expressions in `bundle-platform.yml` to observe which
/// jobs actually run for a given set of workflow inputs.
fn evaluate_bundle_platform<'a>(
    jobs: &'a serde_json::Map<String, Value>,
    inputs: &BTreeMap<&str, Value>,
) -> BTreeSet<&'a str> {
    let mut results: BTreeMap<String, &'static str> = BTreeMap::new();
    while results.len() < jobs.len() {
        let before = results.len();
        for (name, job) in jobs {
            if results.contains_key(name) {
                continue;
            }
            let needs: Vec<String> = match &job["needs"] {
                Value::String(n) => vec![n.clone()],
                Value::Array(ns) => ns.iter().map(|v| v.as_str().unwrap().to_owned()).collect(),
                _ => Vec::new(),
            };
            if !needs.iter().all(|n| results.contains_key(n)) {
                continue;
            }
            let raw = job["if"].as_str().unwrap_or("true").trim();
            let expr = raw
                .strip_prefix("${{")
                .and_then(|s| s.strip_suffix("}}"))
                .unwrap_or(raw)
                .trim();
            let has_status = ["always()", "cancelled()", "success()", "failure()"]
                .iter()
                .any(|f| expr.contains(f));
            let runs = (has_status || needs.iter().all(|n| results[n] == "success"))
                && eval_expr(expr, inputs, &results);
            results.insert(name.clone(), if runs { "success" } else { "skipped" });
        }
        assert!(results.len() > before, "cycle in bundle-platform.yml needs");
    }
    jobs.keys()
        .filter(|name| results[*name] == "success")
        .map(String::as_str)
        .collect()
}

#[derive(Clone, Debug, PartialEq)]
enum Tok {
    Open,
    Close,
    Comma,
    Not,
    And,
    Or,
    Eq,
    Ne,
    Text(String),
    Name(String),
}

fn lex(src: &str) -> Vec<Tok> {
    let mut out = Vec::new();
    let bytes = src.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b' ' | b'\n' | b'\r' | b'\t' => i += 1,
            b'(' => {
                out.push(Tok::Open);
                i += 1;
            }
            b')' => {
                out.push(Tok::Close);
                i += 1;
            }
            b',' => {
                out.push(Tok::Comma);
                i += 1;
            }
            b'!' if bytes.get(i + 1) == Some(&b'=') => {
                out.push(Tok::Ne);
                i += 2;
            }
            b'!' => {
                out.push(Tok::Not);
                i += 1;
            }
            b'&' if bytes.get(i + 1) == Some(&b'&') => {
                out.push(Tok::And);
                i += 2;
            }
            b'|' if bytes.get(i + 1) == Some(&b'|') => {
                out.push(Tok::Or);
                i += 2;
            }
            b'=' if bytes.get(i + 1) == Some(&b'=') => {
                out.push(Tok::Eq);
                i += 2;
            }
            b'\'' => {
                i += 1;
                let start = i;
                while bytes[i] != b'\'' {
                    i += 1;
                }
                out.push(Tok::Text(src[start..i].into()));
                i += 1;
            }
            _ => {
                let start = i;
                while i < bytes.len()
                    && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'.' | b'_' | b'-'))
                {
                    i += 1;
                }
                out.push(Tok::Name(src[start..i].into()));
            }
        }
    }
    out
}

fn eval_expr(
    src: &str,
    inputs: &BTreeMap<&str, Value>,
    results: &BTreeMap<String, &'static str>,
) -> bool {
    let toks = lex(src);
    let mut pos = 0;
    let val = parse_or(&toks, &mut pos, inputs, results);
    assert_eq!(
        pos,
        toks.len(),
        "unparsed tokens in {src}: {:?}",
        &toks[pos..]
    );
    truthy(&val)
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Bool(b) => *b,
        Value::String(s) => !s.is_empty(),
        Value::Null => false,
        _ => true,
    }
}

fn eat(toks: &[Tok], pos: &mut usize, expected: &Tok) -> bool {
    if toks.get(*pos) == Some(expected) {
        *pos += 1;
        true
    } else {
        false
    }
}

fn parse_or(
    toks: &[Tok],
    pos: &mut usize,
    inputs: &BTreeMap<&str, Value>,
    results: &BTreeMap<String, &'static str>,
) -> Value {
    let mut left = parse_and(toks, pos, inputs, results);
    while eat(toks, pos, &Tok::Or) {
        let right = parse_and(toks, pos, inputs, results);
        if !truthy(&left) {
            left = right;
        }
    }
    left
}

fn parse_and(
    toks: &[Tok],
    pos: &mut usize,
    inputs: &BTreeMap<&str, Value>,
    results: &BTreeMap<String, &'static str>,
) -> Value {
    let mut left = parse_eq(toks, pos, inputs, results);
    while eat(toks, pos, &Tok::And) {
        let right = parse_eq(toks, pos, inputs, results);
        if truthy(&left) {
            left = right;
        }
    }
    left
}

fn parse_eq(
    toks: &[Tok],
    pos: &mut usize,
    inputs: &BTreeMap<&str, Value>,
    results: &BTreeMap<String, &'static str>,
) -> Value {
    let mut left = parse_unary(toks, pos, inputs, results);
    loop {
        if eat(toks, pos, &Tok::Eq) {
            let right = parse_unary(toks, pos, inputs, results);
            left = Value::Bool(left == right);
        } else if eat(toks, pos, &Tok::Ne) {
            let right = parse_unary(toks, pos, inputs, results);
            left = Value::Bool(left != right);
        } else {
            return left;
        }
    }
}

fn parse_unary(
    toks: &[Tok],
    pos: &mut usize,
    inputs: &BTreeMap<&str, Value>,
    results: &BTreeMap<String, &'static str>,
) -> Value {
    if eat(toks, pos, &Tok::Not) {
        return Value::Bool(!truthy(&parse_unary(toks, pos, inputs, results)));
    }
    let tok = toks[*pos].clone();
    *pos += 1;
    match tok {
        Tok::Open => {
            let v = parse_or(toks, pos, inputs, results);
            assert!(eat(toks, pos, &Tok::Close));
            v
        }
        Tok::Text(s) => Value::String(s),
        Tok::Name(name) if eat(toks, pos, &Tok::Open) => {
            let mut args = Vec::new();
            while !eat(toks, pos, &Tok::Close) {
                args.push(parse_or(toks, pos, inputs, results));
                eat(toks, pos, &Tok::Comma);
            }
            match (name.as_str(), args.as_slice()) {
                ("always", []) => Value::Bool(true),
                ("cancelled", []) => Value::Bool(false),
                ("startsWith", [Value::String(s), Value::String(p)]) => {
                    Value::Bool(s.starts_with(p.as_str()))
                }
                _ => panic!("unsupported function {name}"),
            }
        }
        Tok::Name(name) => match name.split('.').collect::<Vec<_>>().as_slice() {
            ["true"] => Value::Bool(true),
            ["false"] => Value::Bool(false),
            ["inputs", key] => inputs
                .get(*key)
                .cloned()
                .unwrap_or_else(|| panic!("unknown input {key}")),
            ["needs", job, "result"] => Value::String(results[*job].into()),
            _ => panic!("unsupported lookup {name}"),
        },
        other => panic!("unexpected token {other:?}"),
    }
}

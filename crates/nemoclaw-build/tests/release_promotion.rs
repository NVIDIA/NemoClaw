// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Release candidates and pre-gate final tags stage internally in `v1-ci`;
//! only a final stable tag copies verified digests to release packages after
//! every gate in `assess` passes.

use serde_json::{Value, json};
use sha2::Digest;
use std::{
    collections::BTreeMap,
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Output},
};

const VERSIONS: &str = include_str!("../../../versions.json");
const RELEASE_NAMESPACE: &str = "ghcr.io/nvidia/nemoclaw/v1";

fn workflow() -> Value {
    serde_saphyr::from_str(include_str!("../../../.github/workflows/release.yml")).unwrap()
}

fn internal_packages_action() -> Value {
    serde_saphyr::from_str(include_str!(
        "../../../.github/actions/internal-packages/action.yml"
    ))
    .unwrap()
}

fn step<'a>(workflow: &'a Value, job: &str, name: &str) -> &'a Value {
    workflow["jobs"][job]["steps"]
        .as_array()
        .unwrap_or_else(|| panic!("release.yml has no {job} job"))
        .iter()
        .find(|candidate| candidate["name"] == name)
        .unwrap_or_else(|| panic!("{job} has no step {name:?}"))
}

fn sha256_hex(bytes: &[u8]) -> String {
    nemoclaw_build::hex(&sha2::Sha256::digest(bytes))
}

fn digest(bytes: &[u8]) -> String {
    format!("sha256:{}", sha256_hex(bytes))
}

fn write_exec(path: &Path, body: &str) {
    fs::write(path, body).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

fn install_sha256sum_shim(bin: &Path) {
    if !["/usr/bin/sha256sum", "/bin/sha256sum"]
        .iter()
        .any(|path| Path::new(path).exists())
    {
        write_exec(
            &bin.join("sha256sum"),
            "#!/bin/sh\nexec /usr/bin/shasum -a 256 \"$@\"\n",
        );
    }
}

fn run_bash(script: &str, cwd: &Path, bin: &Path, env: &[(&str, &str)]) -> Output {
    Command::new("/bin/bash")
        .args(["-euo", "pipefail", "-c", script])
        .env_clear()
        .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
        .envs(env.iter().copied())
        .current_dir(cwd)
        .output()
        .unwrap()
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

#[test]
fn staging_requires_internal_v1_ci_even_when_release_packages_are_public() {
    let wf = workflow();
    let check_step = step(&wf, "stage", "Require internal packages");
    let namespace = check_step["with"]["namespace"].as_str().unwrap();
    let names = check_step["with"]["names"].as_str().unwrap();
    let required = check_step["with"]["required"].as_str().unwrap();
    let action = internal_packages_action();
    let script = action["runs"]["steps"][0]["run"].as_str().unwrap();

    let run_check = |v1_ci_visibility: Option<&str>| -> Output {
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("bin");
        fs::create_dir(&bin).unwrap();
        let ci_line = match v1_ci_visibility {
            Some(vis) => format!("'nemoclaw%2Fv1-ci') printf '%s\\n' '{vis}' ;;"),
            None => "'nemoclaw%2Fv1-ci') exit 1 ;;".into(),
        };
        let gh = format!(
            r#"#!/bin/sh
pkg=${{2#/orgs/NVIDIA/packages/container/}}
case "$pkg" in
  {ci_line}
  nemoclaw%2Fv1%2Fdeepagents|nemoclaw%2Fv1%2Fhermes|nemoclaw%2Fv1%2Fopenclaw|nemoclaw%2Fv1%2Follama-proxy)
    printf 'public\n' ;;
  nemoclaw%2Fv1%2F*)
    printf 'internal\n' ;;
  *)
    exit 1 ;;
esac
"#
        );
        write_exec(&bin.join("gh"), &gh);
        let output_file = root.path().join("output");
        run_bash(
            script,
            root.path(),
            &bin,
            &[
                ("NAMESPACE", namespace),
                ("NAMES", names),
                ("REQUIRED", required),
                ("GH_TOKEN", "token"),
                ("GITHUB_OUTPUT", output_file.to_str().unwrap()),
            ],
        )
    };

    // Public v1/<image> packages must not block internal staging when v1-ci is internal.
    let ok = run_check(Some("internal"));
    assert!(
        ok.status.success(),
        "staging check failed with internal v1-ci and public v1/*: {}{}",
        String::from_utf8_lossy(&ok.stdout),
        String::from_utf8_lossy(&ok.stderr),
    );
    // If v1-ci itself is public or missing, staging must still fail.
    assert!(
        !run_check(Some("public")).status.success(),
        "public v1-ci must fail staging"
    );
    assert!(
        !run_check(None).status.success(),
        "missing v1-ci must fail staging"
    );
}

#[test]
fn staging_pushes_only_to_internal_v1_ci_and_formats_rc_vs_final_artifacts() {
    let wf = workflow();
    let join_script = step(&wf, "stage", "Join each image's platforms")["run"]
        .as_str()
        .unwrap();
    let draft_script = step(&wf, "stage", "Draft the release")["run"]
        .as_str()
        .unwrap();
    let (metadata, hermes_digest) = super::release_pins::hermes_image();
    let bundle: Value = serde_json::from_slice(&metadata).unwrap();
    let blobs: BTreeMap<String, String> = bundle["blobs"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned()))
        .collect();
    let hermes_index = blobs.get(&hermes_digest).unwrap().clone();
    let (registry, _) = super::registry_metadata::registry(blobs);
    let ci_package = format!("{registry}/nvidia/nemoclaw/v1-ci");

    let arm64 = format!("sha256:{}", "1".repeat(64));
    let amd64 = format!("sha256:{}", "2".repeat(64));
    let proxy_index = json!({
        "schemaVersion": 2,
        "mediaType": "application/vnd.oci.image.index.v1+json",
        "manifests": [
            {"digest": arm64, "platform": {"os": "linux", "architecture": "arm64"}},
            {"digest": amd64, "platform": {"os": "linux", "architecture": "amd64"}}
        ]
    })
    .to_string();
    let proxy_digest = digest(proxy_index.as_bytes());

    let candidate_sha = "a".repeat(40);
    let source_sha = "b".repeat(40);

    for (tag, is_rc) in [("v0.1.1-rc.1", true), ("v0.1.1", false)] {
        let root = tempfile::tempdir().unwrap();
        let fixture = root.path().join("fixture");
        let bin = root.path().join("bin");
        let work = root.path().join("work");
        fs::create_dir_all(&fixture).unwrap();
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(work.join(".github/scripts")).unwrap();
        fs::write(work.join("versions.json"), VERSIONS).unwrap();
        fs::write(fixture.join("hermes.index.json"), &hermes_index).unwrap();
        fs::write(fixture.join("hermes.digest"), &hermes_digest).unwrap();
        fs::write(fixture.join("ollama-proxy.index.json"), &proxy_index).unwrap();
        fs::write(fixture.join("ollama-proxy.digest"), &proxy_digest).unwrap();
        fs::create_dir_all(root.path().join("cli-bundles")).unwrap();
        fs::write(
            root.path().join("cli-bundles/SHA256SUMS"),
            format!("{}  nemoclaw-{tag}-linux_amd64.tar.gz\n", "3".repeat(64)),
        )
        .unwrap();
        fs::write(
            root.path().join("cli-bundles/nemoclaw-placeholder"),
            b"bundle",
        )
        .unwrap();
        fs::write(root.path().join("cli-bundles/release-evidence.json"), "{}").unwrap();
        fs::write(root.path().join("cli-signing.md"), "Unsigned RC\n").unwrap();

        install_sha256sum_shim(&bin);
        write_exec(
            &work.join(".github/scripts/image-sbom.sh"),
            r#"#!/bin/sh
set -eu
printf '%s %s\n' "$1" "$2" >> "$FIXTURE/sbom.log"
printf '{"spdxVersion":"SPDX-2.3"}\n' > "$3"
"#,
        );
        write_exec(
            &bin.join("docker"),
            r#"#!/bin/sh
set -eu
echo "$*" >> "$FIXTURE/docker.log"
case "$1" in
  login) exec cat > /dev/null ;;
  logout) exit 0 ;;
esac
if [ "$1 $2 $3" = "buildx imagetools create" ]; then
  test "$4" = "--tag" || exit 2
  target=$5
  case "$target" in
    "$CI_PACKAGE":*) ;;
    *) echo "FORBIDDEN TARGET: $target" >&2; exit 9 ;;
  esac
  exit 0
fi
if [ "$1 $2 $3" = "buildx imagetools inspect" ]; then
  ref=$4
  case "$ref" in
    "$CI_PACKAGE":hermes-*) img=hermes ;;
    "$CI_PACKAGE":ollama-proxy-*) img=ollama-proxy ;;
    "$CI_PACKAGE@"*)
      d=${ref#"$CI_PACKAGE@"}
      if [ "$d" = "$(cat "$FIXTURE/hermes.digest")" ]; then img=hermes
      elif [ "$d" = "$(cat "$FIXTURE/ollama-proxy.digest")" ]; then img=ollama-proxy
      else exit 3; fi
      ;;
    *) echo "FORBIDDEN INSPECT: $ref" >&2; exit 8 ;;
  esac
  if [ "${5:-}" = "--raw" ]; then
    cat "$FIXTURE/$img.index.json"
  else
    cat "$FIXTURE/$img.digest"
    echo
  fi
  exit 0
fi
exit 2
"#,
        );
        write_exec(
            &bin.join("cargo"),
            r#"#!/bin/sh
set -eu
while [ "$1" != -- ]; do shift; done
shift
if [ "$1" = "release-notes" ]; then
  printf '## Support matrix\n'
  exit 0
fi
exec "$CONTROLLER_BIN" "$@"
"#,
        );
        write_exec(
            &bin.join("gh"),
            r#"#!/bin/sh
set -eu
echo "$*" >> "$FIXTURE/gh.log"
case "$1 $2" in
  "release view") exit 1 ;;
  "release create"|"release upload"|"release edit") exit 0 ;;
esac
exit 2
"#,
        );

        let gh_output = root.path().join("gh-output");
        let common_env = [
            ("FIXTURE", fixture.to_str().unwrap()),
            ("RUNNER_TEMP", root.path().to_str().unwrap()),
            ("GITHUB_OUTPUT", gh_output.to_str().unwrap()),
            ("GITHUB_ACTOR", "releaser"),
            ("GITHUB_SHA", candidate_sha.as_str()),
            ("GITHUB_REPOSITORY", "NVIDIA/NemoClaw"),
            ("GH_TOKEN", "token"),
            ("CI_PACKAGE", ci_package.as_str()),
            ("RELEASE_NAMESPACE", RELEASE_NAMESPACE),
            ("PACKAGE", ci_package.as_str()),
            ("SYFT", "syft"),
            ("NAMES", "hermes ollama-proxy"),
            ("AGENTS", "hermes"),
            ("SOURCE", source_sha.as_str()),
            (
                "CLI_SOURCE",
                "https://github.com/NVIDIA/NemoClaw/actions/runs/1",
            ),
            ("TAG", tag),
            ("CONTROLLER_BIN", env!("CARGO_BIN_EXE_nemoclaw-build")),
        ];

        let join_out = run_bash(join_script, &work, &bin, &common_env);
        assert!(
            join_out.status.success(),
            "{tag} join failed: {}{}",
            String::from_utf8_lossy(&join_out.stdout),
            String::from_utf8_lossy(&join_out.stderr),
        );

        let draft_out = run_bash(draft_script, &work, &bin, &common_env);
        assert!(
            draft_out.status.success(),
            "{tag} draft failed: {}{}",
            String::from_utf8_lossy(&draft_out.stdout),
            String::from_utf8_lossy(&draft_out.stderr),
        );

        let docker_log = fs::read_to_string(fixture.join("docker.log")).unwrap();
        assert!(
            !docker_log.contains(&format!("{RELEASE_NAMESPACE}/")),
            "{tag}: stage must never touch public RELEASE_NAMESPACE: {docker_log}"
        );
        assert!(
            docker_log.contains(&format!("--tag {ci_package}:hermes-{tag}")),
            "{tag}: expected internal staged tag: {docker_log}"
        );

        let inventory: Value =
            serde_json::from_slice(&fs::read(root.path().join("inventory.json")).unwrap()).unwrap();
        assert_eq!(
            inventory[0]["repository"],
            format!("{RELEASE_NAMESPACE}/hermes")
        );
        assert_eq!(inventory[0]["index_digest"], hermes_digest);

        let sbom_log = fs::read_to_string(fixture.join("sbom.log")).unwrap();
        for line in sbom_log.lines() {
            assert!(
                line.starts_with(&format!("{ci_package}@sha256:")),
                "{tag}: image-sbom.sh must inspect internal CI_PACKAGE, got: {line}"
            );
        }
        let sboms: Value =
            serde_json::from_slice(&fs::read(root.path().join("sboms/sboms.json")).unwrap())
                .unwrap();
        assert!(
            sboms.as_array().unwrap().iter().all(|e| e["reference"]
                .as_str()
                .unwrap()
                .starts_with(RELEASE_NAMESPACE)),
            "{tag}: sboms.json must record canonical release subjects: {sboms}"
        );

        let notes = fs::read_to_string(root.path().join("notes.md")).unwrap();
        let pins: Value =
            serde_json::from_slice(&fs::read(root.path().join("version-pins.json")).unwrap())
                .unwrap();
        let expected_repo = if is_rc {
            ci_package.clone()
        } else {
            format!("{RELEASE_NAMESPACE}/hermes")
        };
        assert!(
            notes.contains(&format!("`{expected_repo}@{hermes_digest}`")),
            "{tag}: notes should reference {expected_repo}@{hermes_digest}: {notes}"
        );
        assert_eq!(
            pins["components"]["hermes"]["image"],
            format!("{expected_repo}@{hermes_digest}"),
            "{tag}: version-pins.json hermes image"
        );
        assert_eq!(
            pins["agentImages"][0]["reference"],
            format!("{expected_repo}@{hermes_digest}"),
            "{tag}: version-pins.json agentImages reference"
        );
    }
}

#[test]
fn assess_rechecks_internal_staging_and_promote_copies_verified_digests_only() {
    let wf = workflow();
    let recheck_script = step(&wf, "assess", "Recheck the staged registry digests")["run"]
        .as_str()
        .unwrap();
    let verify_script = step(
        &wf,
        "promote",
        "Verify the staged inventory and release packages",
    )["run"]
        .as_str()
        .unwrap();
    let copy_script = step(
        &wf,
        "promote",
        "Copy verified digests to the release packages",
    )["run"]
        .as_str()
        .unwrap();

    let arm64 = format!("sha256:{}", "a".repeat(64));
    let amd64 = format!("sha256:{}", "b".repeat(64));
    let index_json = json!({
        "schemaVersion": 2,
        "mediaType": "application/vnd.oci.image.index.v1+json",
        "manifests": [
            {
                "mediaType": "application/vnd.oci.image.manifest.v1+json",
                "digest": arm64,
                "platform": {"os": "linux", "architecture": "arm64"}
            },
            {
                "mediaType": "application/vnd.oci.image.manifest.v1+json",
                "digest": amd64,
                "platform": {"os": "linux", "architecture": "amd64"}
            }
        ]
    })
    .to_string();
    let index_digest = digest(index_json.as_bytes());
    let wrong_digest = format!("sha256:{}", "f".repeat(64));
    let inventory_bytes = serde_json::to_vec(&json!([
        {
            "name": "hermes",
            "repository": format!("{RELEASE_NAMESPACE}/hermes"),
            "index_digest": index_digest,
            "manifests": serde_json::from_str::<Value>(&index_json).unwrap(),
        }
    ]))
    .unwrap();
    let inventory_sha = sha256_hex(&inventory_bytes);

    let ci_package = "ghcr.io/nvidia/nemoclaw/v1-ci";
    let tag = "v0.1.1";

    // 1. assess rechecks internal staged digest and rejects drift.
    for (observed_digest, expected_ok) in [(&index_digest, true), (&wrong_digest, false)] {
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("bin");
        let fixture = root.path().join("fixture");
        let inputs = root.path().join("security-inputs");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&fixture).unwrap();
        fs::create_dir_all(&inputs).unwrap();
        fs::write(inputs.join("inventory.json"), &inventory_bytes).unwrap();
        fs::write(fixture.join("index.json"), &index_json).unwrap();
        fs::write(fixture.join("digest"), observed_digest).unwrap();
        write_exec(
            &bin.join("docker"),
            r#"#!/bin/sh
set -eu
echo "$*" >> "$FIXTURE/docker.log"
case "$1" in
  login) exec cat > /dev/null ;;
  logout) exit 0 ;;
esac
test "$1 $2 $3" = "buildx imagetools inspect" || exit 2
case "$4" in
  "$CI_PACKAGE":hermes-"$TAG")
    cat "$FIXTURE/digest"; echo ;;
  "$CI_PACKAGE@"*)
    cat "$FIXTURE/index.json" ;;
  *)
    echo "UNEXPECTED INSPECT: $4" >&2; exit 9 ;;
esac
"#,
        );
        write_exec(
            &bin.join("cargo"),
            r#"#!/bin/sh
set -eu
while [ "$1" != -- ]; do shift; done
shift
exec "$CONTROLLER_BIN" "$@"
"#,
        );
        let out = run_bash(
            recheck_script,
            &repo_root(),
            &bin,
            &[
                ("RUNNER_TEMP", root.path().to_str().unwrap()),
                ("FIXTURE", fixture.to_str().unwrap()),
                ("GH_TOKEN", "token"),
                ("GITHUB_ACTOR", "releaser"),
                ("CI_PACKAGE", ci_package),
                ("TAG", tag),
                ("CONTROLLER_BIN", env!("CARGO_BIN_EXE_nemoclaw-build")),
            ],
        );
        assert_eq!(
            out.status.success(),
            expected_ok,
            "assess recheck observed={observed_digest}: {}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr),
        );
        let docker_log = fs::read_to_string(fixture.join("docker.log")).unwrap();
        assert!(
            !docker_log.contains(&format!("{RELEASE_NAMESPACE}/")),
            "assess must inspect internal CI_PACKAGE only: {docker_log}"
        );
    }

    // 2. promote verify accepts existing public/internal release packages and rejects missing ones or bad checksums.
    for (pkg_mode, inv_sha, is_draft, expected_ok) in [
        ("public", inventory_sha.as_str(), "true", true),
        ("internal", inventory_sha.as_str(), "true", true),
        ("missing", inventory_sha.as_str(), "true", false),
        (
            "public",
            "0000000000000000000000000000000000000000000000000000000000000000",
            "true",
            false,
        ),
        ("public", inventory_sha.as_str(), "false", false),
    ] {
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("bin");
        let fixture = root.path().join("fixture");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&fixture).unwrap();
        fs::write(fixture.join("inventory.json"), &inventory_bytes).unwrap();
        install_sha256sum_shim(&bin);
        write_exec(
            &bin.join("gh"),
            &format!(
                r#"#!/bin/sh
set -eu
case "$1 $2" in
  "release view")
    printf '%s\n' "{is_draft}" ;;
  "release download")
    while [ $# -gt 0 ]; do
      [ "$1" = "--output" ] && out=$2
      shift
    done
    cp "$FIXTURE/inventory.json" "$out" ;;
  api*)
    if [ "{pkg_mode}" = "missing" ]; then exit 1; fi
    printf '%s\n' "{pkg_mode}" ;;
  *) exit 2 ;;
esac
"#
            ),
        );
        let out = run_bash(
            verify_script,
            &repo_root(),
            &bin,
            &[
                ("RUNNER_TEMP", root.path().to_str().unwrap()),
                ("FIXTURE", fixture.to_str().unwrap()),
                ("GH_TOKEN", "token"),
                ("GITHUB_REPOSITORY", "NVIDIA/NemoClaw"),
                ("RELEASE_NAMESPACE", RELEASE_NAMESPACE),
                ("TAG", tag),
                ("INVENTORY_SHA256", inv_sha),
            ],
        );
        assert_eq!(
            out.status.success(),
            expected_ok,
            "promote verify mode={pkg_mode} draft={is_draft}: {}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr),
        );
    }

    // 3. promote copy copies by immutable digest from CI_PACKAGE@$digest to $repository:$TAG and verifies promotion.
    for (promoted_digest, expected_ok) in [(&index_digest, true), (&wrong_digest, false)] {
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("bin");
        let fixture = root.path().join("fixture");
        let promote_dir = root.path().join("promote");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&fixture).unwrap();
        fs::create_dir_all(&promote_dir).unwrap();
        fs::write(promote_dir.join("inventory.json"), &inventory_bytes).unwrap();
        fs::write(fixture.join("index.json"), &index_json).unwrap();
        fs::write(fixture.join("promoted.digest"), promoted_digest).unwrap();
        write_exec(
            &bin.join("docker"),
            r#"#!/bin/sh
set -eu
echo "$*" >> "$FIXTURE/docker.log"
case "$1" in
  login) exec cat > /dev/null ;;
  logout) exit 0 ;;
esac
if [ "$1 $2 $3" = "buildx imagetools create" ]; then
  test "$4" = "--tag" || exit 2
  test "$5" = "$RELEASE_NAMESPACE/hermes:$TAG" || exit 3
  # Must copy by immutable digest, never by mutable tag.
  case "$6" in
    "$CI_PACKAGE@sha256:"*) exit 0 ;;
    *) echo "EXPECTED DIGEST SOURCE, GOT: $6" >&2; exit 4 ;;
  esac
fi
if [ "$1 $2 $3" = "buildx imagetools inspect" ]; then
  case "$4" in
    "$RELEASE_NAMESPACE/hermes:$TAG")
      cat "$FIXTURE/promoted.digest"; echo ;;
    "$RELEASE_NAMESPACE/hermes@"*)
      cat "$FIXTURE/index.json" ;;
    *) exit 5 ;;
  esac
  exit 0
fi
exit 2
"#,
        );
        write_exec(
            &bin.join("cargo"),
            r#"#!/bin/sh
set -eu
while [ "$1" != -- ]; do shift; done
shift
exec "$CONTROLLER_BIN" "$@"
"#,
        );
        let gh_output = root.path().join("gh-output");
        let out = run_bash(
            copy_script,
            &repo_root(),
            &bin,
            &[
                ("RUNNER_TEMP", root.path().to_str().unwrap()),
                ("FIXTURE", fixture.to_str().unwrap()),
                ("GITHUB_OUTPUT", gh_output.to_str().unwrap()),
                ("GH_TOKEN", "token"),
                ("GITHUB_ACTOR", "releaser"),
                ("CI_PACKAGE", ci_package),
                ("RELEASE_NAMESPACE", RELEASE_NAMESPACE),
                ("TAG", tag),
                ("CONTROLLER_BIN", env!("CARGO_BIN_EXE_nemoclaw-build")),
            ],
        );
        assert_eq!(
            out.status.success(),
            expected_ok,
            "promote copy digest={promoted_digest}: {}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr),
        );
        if expected_ok {
            let outputs = fs::read_to_string(&gh_output).unwrap();
            let line = outputs
                .lines()
                .find_map(|l| l.strip_prefix("images="))
                .expect("promote must output images JSON for attest");
            let images: Value = serde_json::from_str(line).unwrap();
            assert_eq!(
                images,
                json!([{
                    "name": "hermes",
                    "repository": format!("{RELEASE_NAMESPACE}/hermes"),
                    "digest": index_digest,
                }])
            );
        }
    }
}

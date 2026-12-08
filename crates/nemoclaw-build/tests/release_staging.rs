// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//! Release candidates stage internally without touching public stable packages,
//! only a final stable tag's promotion step may copy verified digests into
//! release packages after all required gates pass, and CI image pruning
//! preserves staged release indexes and their platforms.

use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Output},
};

const SOURCE: &str = "2222222222222222222222222222222222222222";
const COMMIT: &str = "1111111111111111111111111111111111111111";
const VERSIONS: &str = include_str!("../../../versions.json");

fn release_workflow() -> Value {
    serde_saphyr::from_str(include_str!("../../../.github/workflows/release.yml")).unwrap()
}

fn images_workflow() -> Value {
    serde_saphyr::from_str(include_str!("../../../.github/workflows/images.yml")).unwrap()
}

fn internal_packages_action() -> Value {
    serde_saphyr::from_str(include_str!(
        "../../../.github/actions/internal-packages/action.yml"
    ))
    .unwrap()
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    nemoclaw_build::hex(&sha2::Sha256::digest(bytes))
}

fn digest(bytes: &[u8]) -> String {
    format!("sha256:{}", sha256_hex(bytes))
}

fn write_executable(path: &Path, content: &str) {
    fs::write(path, content).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

fn install_sha256sum_if_missing(bin: &Path) {
    if !["/usr/bin/sha256sum", "/bin/sha256sum"]
        .iter()
        .any(|path| Path::new(path).exists())
    {
        write_executable(
            &bin.join("sha256sum"),
            "#!/bin/sh\nexec /usr/bin/shasum -a 256 \"$@\"\n",
        );
    }
}

fn step_run(workflow: &Value, job: &str, step_name: &str) -> String {
    workflow["jobs"][job]["steps"]
        .as_array()
        .unwrap_or_else(|| panic!("workflow has no {job} job"))
        .iter()
        .find(|step| step["name"] == step_name)
        .unwrap_or_else(|| panic!("{job} has no step {step_name:?}"))["run"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// Evaluate `stage`'s `internal-packages` check with the real composite action
/// script and fake `gh` returning each package's visibility.
fn run_stage_internal_packages_check(
    visibilities: &[(&str, Option<&str>)],
    names_override: Option<&str>,
) -> Output {
    let workflow = release_workflow();
    let step = workflow["jobs"]["stage"]["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|step| step["uses"] == "./.github/actions/internal-packages")
        .expect("stage job runs ./.github/actions/internal-packages");
    let with = &step["with"];
    let namespace = with["namespace"]
        .as_str()
        .unwrap()
        .replace(
            "${{ env.RELEASE_NAMESPACE }}",
            workflow["env"]["RELEASE_NAMESPACE"].as_str().unwrap(),
        )
        .replace(
            "${{ env.CI_PACKAGE }}",
            workflow["env"]["CI_PACKAGE"].as_str().unwrap(),
        );
    let names = with["names"].as_str().unwrap().replace(
        "${{ steps.images.outputs.names }}",
        names_override.unwrap_or("hermes ollama-proxy"),
    );
    let required = with["required"].as_str().unwrap();

    let action = internal_packages_action();
    let script = action["runs"]["steps"][0]["run"].as_str().unwrap();

    let root = tempfile::tempdir().unwrap();
    let bin = root.path().join("bin");
    let vis_dir = root.path().join("vis");
    fs::create_dir(&bin).unwrap();
    fs::create_dir(&vis_dir).unwrap();
    for (pkg, vis) in visibilities {
        if let Some(vis) = vis {
            let encoded = pkg.replace('/', "%2F");
            fs::write(vis_dir.join(encoded), vis).unwrap();
        }
    }
    write_executable(
        &bin.join("gh"),
        r#"#!/bin/sh
set -eu
endpoint=$2
pkg=${endpoint#/orgs/NVIDIA/packages/container/}
if [ -f "$VIS_DIR/$pkg" ]; then
  cat "$VIS_DIR/$pkg"
  exit 0
fi
exit 1
"#,
    );
    Command::new("/bin/bash")
        .args(["-euo", "pipefail", "-c", script])
        .env_clear()
        .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
        .env("VIS_DIR", &vis_dir)
        .env("NAMESPACE", &namespace)
        .env("NAMES", &names)
        .env("REQUIRED", required)
        .env("GH_TOKEN", "token")
        .env("GITHUB_OUTPUT", root.path().join("output"))
        .output()
        .unwrap()
}

/// Fixture providing a local HTTP OCI registry serving Hermes metadata blobs,
/// plus fake `docker`, `cargo`, and `gh` helpers to exercise `stage`, `assess`,
/// and `promote` scripts from `release.yml`.
struct StagingFixture {
    root: tempfile::TempDir,
    registry: String,
    hermes_index_digest: String,
    proxy_index_digest: String,
    hermes_amd64_digest: String,
}

impl StagingFixture {
    fn new() -> Self {
        let mut catalog = nemoclaw_sdk::fabric_catalog::FabricCatalog::bundled()
            .for_adapter("nvidia.fabric.hermes");
        let mut runtime: Value =
            serde_json::from_str(include_str!("../../../image/fabric/runtime.json")).unwrap();
        runtime["binaries"] = json!({"nvidia.fabric.hermes": ["/opt/fabric/bin/python"]});
        catalog.runtime = Some(serde_json::from_value(runtime).unwrap());
        let catalog_label = serde_json::to_string(&catalog).unwrap();

        let mut blobs = BTreeMap::new();
        let mut hermes_manifests = Vec::new();
        let mut hermes_amd64_digest = String::new();
        let mut hermes_arm64_digest = String::new();
        for arch in ["arm64", "amd64"] {
            let config = json!({
                "os": "linux",
                "architecture": arch,
                "config": {"Labels": {"io.nemoclaw.fabric.catalog": catalog_label}}
            })
            .to_string();
            let config_digest = digest(config.as_bytes());
            let manifest = json!({
                "schemaVersion": 2,
                "mediaType": "application/vnd.oci.image.manifest.v1+json",
                "config": {
                    "mediaType": "application/vnd.oci.image.config.v1+json",
                    "digest": config_digest,
                    "size": config.len()
                },
                "layers": [{
                    "mediaType": "application/vnd.oci.image.layer.v1.tar+gzip",
                    "digest": digest(arch.as_bytes()),
                    "size": arch.len()
                }]
            })
            .to_string();
            let manifest_digest = digest(manifest.as_bytes());
            if arch == "amd64" {
                hermes_amd64_digest = manifest_digest.clone();
            } else {
                hermes_arm64_digest = manifest_digest.clone();
            }
            hermes_manifests.push(json!({
                "mediaType": "application/vnd.oci.image.manifest.v1+json",
                "digest": manifest_digest,
                "size": manifest.len(),
                "platform": {"os": "linux", "architecture": arch}
            }));
            blobs.insert(config_digest, config);
            blobs.insert(manifest_digest, manifest);
        }
        let hermes_index_raw = json!({
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.index.v1+json",
            "manifests": hermes_manifests
        })
        .to_string();
        let hermes_index_digest = digest(hermes_index_raw.as_bytes());
        blobs.insert(hermes_index_digest.clone(), hermes_index_raw.clone());

        let (registry, _) = super::registry_metadata::registry(blobs);

        let proxy_amd64_digest = format!("sha256:{}", "1".repeat(64));
        let proxy_arm64_digest = format!("sha256:{}", "2".repeat(64));
        let proxy_index_raw = json!({
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.index.v1+json",
            "manifests": [
                {
                    "mediaType": "application/vnd.oci.image.manifest.v1+json",
                    "digest": proxy_arm64_digest,
                    "size": 512,
                    "platform": {"os": "linux", "architecture": "arm64"}
                },
                {
                    "mediaType": "application/vnd.oci.image.manifest.v1+json",
                    "digest": proxy_amd64_digest,
                    "size": 512,
                    "platform": {"os": "linux", "architecture": "amd64"}
                }
            ]
        })
        .to_string();
        let proxy_index_digest = digest(proxy_index_raw.as_bytes());

        let root = tempfile::tempdir().unwrap();
        let fixture = root.path().join("fixture");
        let bin = root.path().join("bin");
        let reg_state = root.path().join("reg-state");
        let cli_bundles = root.path().join("cli-bundles");
        fs::create_dir_all(&fixture).unwrap();
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&reg_state).unwrap();
        fs::create_dir_all(&cli_bundles).unwrap();

        fs::write(fixture.join("hermes.index.json"), &hermes_index_raw).unwrap();
        fs::write(fixture.join("ollama-proxy.index.json"), &proxy_index_raw).unwrap();
        fs::write(fixture.join("hermes.digest"), &hermes_index_digest).unwrap();
        fs::write(fixture.join("ollama-proxy.digest"), &proxy_index_digest).unwrap();
        fs::write(fixture.join("versions.json"), VERSIONS).unwrap();
        fs::write(
            cli_bundles.join("SHA256SUMS"),
            format!("{}  nemoclaw-test.tar.gz\n", "a".repeat(64)),
        )
        .unwrap();
        fs::write(cli_bundles.join("nemoclaw-test.tar.gz"), b"archive").unwrap();
        fs::write(cli_bundles.join("release-evidence.json"), b"{}").unwrap();
        fs::write(root.path().join("cli-signing.md"), "Signed.\n").unwrap();

        // Pre-seed per-platform manifests and cached SBOMs in reg-state for CI_PACKAGE.
        for (plat_digest, name) in [
            (&hermes_amd64_digest, "hermes"),
            (&hermes_arm64_digest, "hermes"),
            (&proxy_amd64_digest, "ollama-proxy"),
            (&proxy_arm64_digest, "ollama-proxy"),
        ] {
            let hex = plat_digest.strip_prefix("sha256:").unwrap();
            let sbom = json!({
                "spdxVersion": "SPDX-2.3",
                "SPDXID": "SPDXRef-DOCUMENT",
                "dataLicense": "CC0-1.0",
                "documentNamespace": "https://example.test/sbom",
                "creationInfo": {"creators": ["Tool: fixture"], "created": "2026-01-01T00:00:00Z"},
                "relationships": [{"spdxElementId": "SPDXRef-DOCUMENT", "relationshipType": "DESCRIBES", "relatedSpdxElement": "SPDXRef-image"}],
                "packages": [
                    {"SPDXID": "SPDXRef-image", "primaryPackagePurpose": "CONTAINER", "name": name, "versionInfo": hex,
                     "checksums": [{"algorithm": "SHA256", "checksumValue": hex}]},
                    {"SPDXID": "SPDXRef-pkg", "name": "safe", "versionInfo": "1",
                     "externalRefs": [{"referenceType": "purl", "referenceLocator": "pkg:npm/safe@1"}]}
                ]
            });
            fs::write(
                fixture.join(format!("sbom-{hex}.json")),
                serde_json::to_vec(&sbom).unwrap(),
            )
            .unwrap();
            fs::write(
                reg_state.join(format!("ci-platform-{plat_digest}")),
                format!("{{\"digest\":\"{plat_digest}\"}}"),
            )
            .unwrap();
        }

        // Fake docker that tracks every pushed tag and serves only references
        // actually pushed to each repository (so reading an unpushed repository fails).
        write_executable(
            &bin.join("docker"),
            r#"#!/bin/sh
set -eu
echo "$*" >> "$FIXTURE/docker.log"
case "$1" in
  login) exec cat > /dev/null ;;
  logout) exit 0 ;;
  pull)
    ref=""
    for arg in "$@"; do ref=$arg; done
    hex=${ref##*:sbom-}
    test -f "$FIXTURE/sbom-$hex.json"
    exit 0
    ;;
  create)
    ref=""
    for arg in "$@"; do
      case "$arg" in *:sbom-*) ref=$arg ;; esac
    done
    hex=${ref##*:sbom-}
    echo "cid-$hex"
    exit 0
    ;;
  cp)
    cid=${2%%:*}
    hex=${cid#cid-}
    cp "$FIXTURE/sbom-$hex.json" "$3"
    exit 0
    ;;
  rm) exit 0 ;;
esac

if [ "$1 $2" = "buildx imagetools" ]; then
  sub=$3
  shift 3
  if [ "$sub" = "create" ]; then
    tag=""
    prefer_index="true"
    sources=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --tag) tag=$2; shift 2 ;;
        --prefer-index=*) prefer_index=${1#--prefer-index=}; shift ;;
        *) sources="$sources $1"; shift ;;
      esac
    done
    echo "PUSH tag=$tag prefer_index=$prefer_index sources=$sources" >> "$FIXTURE/pushes.log"
    repo=${tag%:*}
    tag_name=${tag##*:}
    repo_key=$(printf '%s' "$repo" | tr '/:' '__')
    img=""
    src_digest=""
    for s in $sources; do
      case "$s" in
        *@sha256:*)
          src_repo=${s%@*}
          src_digest=${s#*@}
          src_key=$(printf '%s' "$src_repo" | tr '/:' '__')
          test -f "$REG_STATE/digest_${src_key}_${src_digest}" || { echo "missing source $s" >&2; exit 1; }
          cp "$REG_STATE/digest_${src_key}_${src_digest}" "$REG_STATE/tmp.index.json"
          ;;
        *:hermes-*) img="hermes" ;;
        *:ollama-proxy-*) img="ollama-proxy" ;;
      esac
    done
    if [ -n "$img" ]; then
      cp "$FIXTURE/$img.index.json" "$REG_STATE/tmp.index.json"
      src_digest=$(cat "$FIXTURE/$img.digest")
    fi
    if [ -n "${PROMOTE_DRIFT_DIGEST:-}" ] && [ "$repo" != "$CI_PACKAGE" ]; then
      src_digest="$PROMOTE_DRIFT_DIGEST"
    fi
    if [ -n "${PROMOTE_DRIFT_INDEX:-}" ] && [ "$repo" != "$CI_PACKAGE" ]; then
      cp "$PROMOTE_DRIFT_INDEX" "$REG_STATE/tmp.index.json"
    fi
    cp "$REG_STATE/tmp.index.json" "$REG_STATE/digest_${repo_key}_${src_digest}"
    printf '%s' "$src_digest" > "$REG_STATE/tag_${repo_key}_${tag_name}"
    exit 0
  elif [ "$sub" = "inspect" ]; then
    ref=$1
    shift
    mode="default"
    while [ $# -gt 0 ]; do
      case "$1" in
        --raw) mode="raw"; shift ;;
        --format) mode="digest"; shift 2 ;;
        *) shift ;;
      esac
    done
    case "$ref" in
      *@sha256:*)
        repo=${ref%@*}
        dg=${ref#*@}
        repo_key=$(printf '%s' "$repo" | tr '/:' '__')
        if [ -f "$REG_STATE/digest_${repo_key}_${dg}" ]; then
          if [ "$mode" = "raw" ]; then
            cat "$REG_STATE/digest_${repo_key}_${dg}"
          else
            echo "$dg"
          fi
          exit 0
        fi
        if [ "$repo" = "$CI_PACKAGE" ] && [ -f "$REG_STATE/ci-platform-${dg}" ]; then
          if [ "$mode" = "raw" ]; then
            cat "$REG_STATE/ci-platform-${dg}"
          else
            echo "$dg"
          fi
          exit 0
        fi
        echo "manifest unknown: $ref" >&2
        exit 1
        ;;
      *)
        repo=${ref%:*}
        tag_name=${ref##*:}
        repo_key=$(printf '%s' "$repo" | tr '/:' '__')
        if [ -f "$REG_STATE/tag_${repo_key}_${tag_name}" ]; then
          dg=$(cat "$REG_STATE/tag_${repo_key}_${tag_name}")
          if [ "$mode" = "raw" ]; then
            cat "$REG_STATE/digest_${repo_key}_${dg}"
          else
            echo "$dg"
          fi
          exit 0
        fi
        echo "manifest unknown: $ref" >&2
        exit 1
        ;;
    esac
  fi
fi
echo "unexpected docker call: $*" >&2
exit 2
"#,
        );

        write_executable(
            &bin.join("cargo"),
            r#"#!/bin/sh
set -eu
while [ "$1" != -- ]; do shift; done
shift
exec "$CONTROLLER_BIN" "$@"
"#,
        );

        write_executable(
            &bin.join("gh"),
            r#"#!/bin/sh
set -eu
echo "$*" >> "$FIXTURE/gh.log"
case "$1 $2" in
  "release view")
    echo "true"
    ;;
  "release create"|"release edit")
    while [ $# -gt 0 ]; do
      if [ "$1" = "--notes-file" ]; then
        cp "$2" "$FIXTURE/draft-notes.md"
      fi
      shift
    done
    ;;
  "release upload")
    shift 3
    while [ $# -gt 0 ]; do
      case "$1" in
        --repo) shift 2 ;;
        --clobber) shift ;;
        *)
          cp "$1" "$FIXTURE/draft-assets/$(basename "$1")"
          shift
          ;;
      esac
    done
    ;;
  "release download")
    shift 3
    out=""
    pattern=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --repo) shift 2 ;;
        --pattern) pattern=$2; shift 2 ;;
        --output) out=$2; shift 2 ;;
        *) shift ;;
      esac
    done
    cp "$FIXTURE/draft-assets/$pattern" "$out"
    ;;
  *)
    if [ "$1" = "api" ]; then
      endpoint=$2
      pkg=${endpoint#/orgs/NVIDIA/packages/container/}
      if [ -f "$VIS_DIR/$pkg" ]; then
        cat "$VIS_DIR/$pkg"
        exit 0
      fi
      exit 1
    fi
    exit 2
    ;;
esac
"#,
        );

        install_sha256sum_if_missing(&bin);
        fs::create_dir_all(fixture.join("draft-assets")).unwrap();
        fs::create_dir_all(root.path().join("vis")).unwrap();

        StagingFixture {
            root,
            registry,
            hermes_index_digest,
            proxy_index_digest,
            hermes_amd64_digest,
        }
    }

    fn ci_package(&self) -> String {
        format!("{}/nvidia/nemoclaw/v1-ci", self.registry)
    }

    fn run_step(
        &self,
        job: &str,
        step_name: &str,
        tag: &str,
        extra_env: &[(&str, &str)],
    ) -> Output {
        let workflow = release_workflow();
        let script = step_run(&workflow, job, step_name);
        let ci_pkg = self.ci_package();
        Command::new("/bin/bash")
            .args(["-euo", "pipefail", "-c", &script])
            .env_clear()
            .env(
                "PATH",
                format!("{}:/usr/bin:/bin", self.root.path().join("bin").display()),
            )
            .env("FIXTURE", self.root.path().join("fixture"))
            .env("REG_STATE", self.root.path().join("reg-state"))
            .env("VIS_DIR", self.root.path().join("vis"))
            .env("RUNNER_TEMP", self.root.path())
            .env("GITHUB_OUTPUT", self.root.path().join("output"))
            .env("GITHUB_STEP_SUMMARY", self.root.path().join("summary.md"))
            .env("GITHUB_REPOSITORY", "NVIDIA/NemoClaw")
            .env("GITHUB_ACTOR", "releaser")
            .env("GITHUB_SHA", COMMIT)
            .env("GITHUB_REF_NAME", tag)
            .env("GH_TOKEN", "token")
            .env("CI_PACKAGE", &ci_pkg)
            .env("PACKAGE", &ci_pkg)
            .env("RELEASE_NAMESPACE", "ghcr.io/nvidia/nemoclaw/v1")
            .env("CONTROLLER_BIN", env!("CARGO_BIN_EXE_nemoclaw-build"))
            .env("NAMES", "hermes ollama-proxy")
            .env("AGENTS", "hermes")
            .env("SOURCE", SOURCE)
            .env("CLI_SOURCE", "https://example.test/runs/1")
            .env("TAG", tag)
            .env("SYFT", "/bin/false")
            .envs(extra_env.iter().copied())
            .current_dir(repo_root())
            .output()
            .unwrap()
    }

    fn set_visibility(&self, package: &str, visibility: Option<&str>) {
        let encoded = package.replace('/', "%2F");
        let path = self.root.path().join("vis").join(encoded);
        match visibility {
            Some(v) => fs::write(path, v).unwrap(),
            None => {
                let _ = fs::remove_file(path);
            }
        }
    }

    fn pushes(&self) -> String {
        fs::read_to_string(self.root.path().join("fixture/pushes.log")).unwrap_or_default()
    }
}

#[test]
fn release_candidate_stages_internally_without_touching_public_stable_packages() {
    // Reproduces job 147081793149: stable packages in nemoclaw/v1/* are public
    // after v0.1.0, while nemoclaw/v1-ci is internal.
    let public_stable = run_stage_internal_packages_check(
        &[
            ("nemoclaw/v1-ci", Some("internal")),
            ("nemoclaw/v1/hermes", Some("public")),
            ("nemoclaw/v1/ollama-proxy", Some("public")),
        ],
        Some("hermes ollama-proxy"),
    );
    assert!(
        public_stable.status.success(),
        "staging must not fail because stable v1/* packages are public: {}{}",
        String::from_utf8_lossy(&public_stable.stdout),
        String::from_utf8_lossy(&public_stable.stderr)
    );

    // The internal staging package itself must still exist and stay non-public.
    for (case, vis) in [("public v1-ci", Some("public")), ("missing v1-ci", None)] {
        let failed = run_stage_internal_packages_check(
            &[
                ("nemoclaw/v1-ci", vis),
                ("nemoclaw/v1/hermes", Some("public")),
                ("nemoclaw/v1/ollama-proxy", Some("public")),
            ],
            Some("hermes ollama-proxy"),
        );
        assert!(!failed.status.success(), "{case} must fail staging");
    }

    // Stage an RC tag and verify every push stays inside CI_PACKAGE.
    let fx = StagingFixture::new();
    let tag = "v0.1.1-rc.1";
    let join = fx.run_step("stage", "Join each image's platforms", tag, &[]);
    assert!(
        join.status.success(),
        "join failed: {}{}",
        String::from_utf8_lossy(&join.stdout),
        String::from_utf8_lossy(&join.stderr)
    );
    let draft = fx.run_step("stage", "Draft the release", tag, &[]);
    assert!(
        draft.status.success(),
        "draft failed: {}{}",
        String::from_utf8_lossy(&draft.stdout),
        String::from_utf8_lossy(&draft.stderr)
    );

    let pushes = fx.pushes();
    assert!(
        !pushes.contains("ghcr.io/nvidia/nemoclaw/v1/"),
        "RC staging must never push to public release namespace: {pushes}"
    );
    assert!(
        pushes.contains(&format!("tag={}:hermes-{tag}", fx.ci_package())),
        "RC hermes index must be staged in CI_PACKAGE: {pushes}"
    );
    assert!(
        pushes.contains(&format!("tag={}:ollama-proxy-{tag}", fx.ci_package())),
        "RC ollama-proxy index must be staged in CI_PACKAGE: {pushes}"
    );

    // Draft notes and version-pins.json give RC testers pullable internal references.
    let notes = fs::read_to_string(fx.root.path().join("fixture/draft-notes.md")).unwrap();
    assert!(
        notes.contains(&format!("{}@{}", fx.ci_package(), fx.hermes_index_digest)),
        "RC draft notes must list the pullable internal staged reference: {notes}"
    );
    let pins: Value = serde_json::from_slice(
        &fs::read(
            fx.root
                .path()
                .join("fixture/draft-assets/version-pins.json"),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        pins["components"]["hermes"]["image"],
        format!("{}@{}", fx.ci_package(), fx.hermes_index_digest)
    );
    assert_eq!(
        pins["agentImages"][0]["reference"],
        format!("{}@{}", fx.ci_package(), fx.hermes_index_digest)
    );

    // inventory.json and sboms.json retain the canonical target release repositories
    // so exception policy and final RC verification bind to the same subject identities.
    let inv: Value = serde_json::from_slice(
        &fs::read(fx.root.path().join("fixture/draft-assets/inventory.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(inv[0]["repository"], "ghcr.io/nvidia/nemoclaw/v1/hermes");
    assert_eq!(inv[0]["index_digest"], fx.hermes_index_digest);
    let sboms: Value = serde_json::from_slice(
        &fs::read(fx.root.path().join("fixture/draft-assets/sboms.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(sboms.as_array().unwrap().len(), 4);
    assert!(sboms.as_array().unwrap().iter().any(|e| {
        e["reference"]
            == format!(
                "ghcr.io/nvidia/nemoclaw/v1/hermes@{}",
                fx.hermes_amd64_digest
            )
    }));
}

#[test]
fn final_release_stages_internally_and_promotes_the_same_verified_digests_after_assessment() {
    let fx = StagingFixture::new();
    let tag = "v0.1.1";

    // Stage pushes only to internal CI_PACKAGE, even for a final tag.
    let join = fx.run_step("stage", "Join each image's platforms", tag, &[]);
    assert!(
        join.status.success(),
        "join failed: {}{}",
        String::from_utf8_lossy(&join.stdout),
        String::from_utf8_lossy(&join.stderr)
    );
    let draft = fx.run_step("stage", "Draft the release", tag, &[]);
    assert!(
        draft.status.success(),
        "draft failed: {}{}",
        String::from_utf8_lossy(&draft.stdout),
        String::from_utf8_lossy(&draft.stderr)
    );
    assert!(
        !fx.pushes().contains("ghcr.io/nvidia/nemoclaw/v1/"),
        "final release staging must not push to v1/* before assessment passes: {}",
        fx.pushes()
    );

    // Final release notes and version-pins.json reference the target v1/* repositories.
    let pins: Value = serde_json::from_slice(
        &fs::read(
            fx.root
                .path()
                .join("fixture/draft-assets/version-pins.json"),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        pins["components"]["hermes"]["image"],
        format!(
            "ghcr.io/nvidia/nemoclaw/v1/hermes@{}",
            fx.hermes_index_digest
        )
    );

    // assess verifies staged digests in CI_PACKAGE (still nothing pushed to v1/*).
    let inv_bytes = fs::read(fx.root.path().join("fixture/draft-assets/inventory.json")).unwrap();
    let inv_sha = sha256_hex(&inv_bytes);
    fs::create_dir_all(fx.root.path().join("security-inputs")).unwrap();
    fs::write(
        fx.root.path().join("security-inputs/inventory.json"),
        &inv_bytes,
    )
    .unwrap();
    let recheck = fx.run_step("assess", "Recheck the staged registry digests", tag, &[]);
    assert!(
        recheck.status.success(),
        "assess staged digest recheck failed: {}{}",
        String::from_utf8_lossy(&recheck.stdout),
        String::from_utf8_lossy(&recheck.stderr)
    );

    // promote refuses a prerelease tag even if invoked directly.
    let rc_refused = fx.run_step(
        "promote",
        "Load the assessed inventory",
        "v0.1.1-rc.1",
        &[("INVENTORY_SHA256", &inv_sha)],
    );
    assert!(
        !rc_refused.status.success(),
        "promotion must refuse prerelease tags"
    );

    // Drifted staged digest in CI_PACKAGE must fail assess before promotion can run.
    let mut drifted_inv: Value = serde_json::from_slice(&inv_bytes).unwrap();
    drifted_inv[0]["index_digest"] = json!(format!("sha256:{}", "d".repeat(64)));
    fs::write(
        fx.root.path().join("security-inputs/inventory.json"),
        serde_json::to_vec(&drifted_inv).unwrap(),
    )
    .unwrap();
    let drifted_recheck = fx.run_step("assess", "Recheck the staged registry digests", tag, &[]);
    assert!(
        !drifted_recheck.status.success(),
        "drifted staged digest in CI_PACKAGE must fail assess"
    );
    fs::write(
        fx.root.path().join("security-inputs/inventory.json"),
        &inv_bytes,
    )
    .unwrap();

    // promote loads the assessed inventory and verifies its SHA-256.
    let load = fx.run_step(
        "promote",
        "Load the assessed inventory",
        tag,
        &[("INVENTORY_SHA256", &inv_sha)],
    );
    assert!(
        load.status.success(),
        "promote load failed: {}{}",
        String::from_utf8_lossy(&load.stdout),
        String::from_utf8_lossy(&load.stderr)
    );

    // Even with a loaded inventory, the promote push step itself refuses prerelease tags
    // without touching any release package.
    let pushes_before = fx.pushes();
    let rc_promote = fx.run_step(
        "promote",
        "Promote the verified digests and verify them",
        "v0.1.1-rc.1",
        &[],
    );
    assert!(
        !rc_promote.status.success(),
        "promote step must refuse prerelease tags"
    );
    assert_eq!(
        fx.pushes(),
        pushes_before,
        "refused prerelease promote must not push any image"
    );

    // Provisioned package check allows both public (stable) and internal packages,
    // and rejects missing packages so workflows never auto-create a package.
    fx.set_visibility("nemoclaw/v1/hermes", Some("public"));
    fx.set_visibility("nemoclaw/v1/ollama-proxy", None);
    let missing_pkg = fx.run_step("promote", "Require provisioned release packages", tag, &[]);
    assert!(
        !missing_pkg.status.success(),
        "missing target release package must block promotion"
    );

    fx.set_visibility("nemoclaw/v1/ollama-proxy", Some("internal"));
    let provisioned = fx.run_step("promote", "Require provisioned release packages", tag, &[]);
    assert!(
        provisioned.status.success(),
        "existing public and internal release packages must be accepted: {}{}",
        String::from_utf8_lossy(&provisioned.stdout),
        String::from_utf8_lossy(&provisioned.stderr)
    );

    // Promote copies the exact verified digests into v1/* and verifies them.
    fs::write(fx.root.path().join("output"), "").unwrap();
    let promoted = fx.run_step(
        "promote",
        "Promote the verified digests and verify them",
        tag,
        &[],
    );
    assert!(
        promoted.status.success(),
        "promotion failed: {}{}",
        String::from_utf8_lossy(&promoted.stdout),
        String::from_utf8_lossy(&promoted.stderr)
    );
    let pushes = fx.pushes();
    assert!(
        pushes.contains(&format!(
            "tag=ghcr.io/nvidia/nemoclaw/v1/hermes:{tag} prefer_index=false sources= {}@{}",
            fx.ci_package(),
            fx.hermes_index_digest
        )),
        "hermes must be promoted by exact verified digest: {pushes}"
    );
    assert!(
        pushes.contains(&format!(
            "tag=ghcr.io/nvidia/nemoclaw/v1/ollama-proxy:{tag} prefer_index=false sources= {}@{}",
            fx.ci_package(),
            fx.proxy_index_digest
        )),
        "ollama-proxy must be promoted by exact verified digest: {pushes}"
    );
    let outputs = fs::read_to_string(fx.root.path().join("output")).unwrap();
    let images_line = outputs
        .lines()
        .find_map(|line| line.strip_prefix("images="))
        .expect("promote must output images JSON for attest");
    let images: Value = serde_json::from_str(images_line).unwrap();
    assert_eq!(
        images,
        json!([
            {
                "name": "hermes",
                "repository": "ghcr.io/nvidia/nemoclaw/v1/hermes",
                "digest": fx.hermes_index_digest
            },
            {
                "name": "ollama-proxy",
                "repository": "ghcr.io/nvidia/nemoclaw/v1/ollama-proxy",
                "digest": fx.proxy_index_digest
            }
        ])
    );

    // Digest drift during promotion must fail before attestation or publication.
    let drifted = fx.run_step(
        "promote",
        "Promote the verified digests and verify them",
        tag,
        &[(
            "PROMOTE_DRIFT_DIGEST",
            &format!("sha256:{}", "f".repeat(64)),
        )],
    );
    assert!(
        !drifted.status.success(),
        "promotion digest mismatch must fail"
    );

    // Platform manifest drift in the promoted index must also fail.
    let bad_index_path = fx.root.path().join("bad-index.json");
    fs::write(
        &bad_index_path,
        json!({
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.index.v1+json",
            "manifests": [{
                "mediaType": "application/vnd.oci.image.manifest.v1+json",
                "digest": format!("sha256:{}", "e".repeat(64)),
                "size": 512,
                "platform": {"os": "linux", "architecture": "amd64"}
            }]
        })
        .to_string(),
    )
    .unwrap();
    let drifted_manifest = fx.run_step(
        "promote",
        "Promote the verified digests and verify them",
        tag,
        &[("PROMOTE_DRIFT_INDEX", bad_index_path.to_str().unwrap())],
    );
    assert!(
        !drifted_manifest.status.success(),
        "promoted platform manifest drift must fail release-verify-promotion"
    );
}

#[test]
fn release_candidates_and_failed_assessments_never_promote_attest_or_publish() {
    let vars = [
        ("RELEASE_SIGNING", "darwin_arm64 windows_amd64"),
        ("MACOS_INSTALLER_SIGNING", "true"),
    ];
    // RC tag stages and runs private candidate security; never assesses, promotes, attests, or publishes.
    let rc = super::release_preflight::results(&vars, "v0.1.1-rc.1", false, |_| "success");
    assert_eq!(rc["stage"], "success");
    assert_eq!(rc["candidate-security"], "success");
    for job in ["assess", "promote", "attest", "release"] {
        assert_eq!(rc[job], "skipped", "RC tag must skip {job}");
    }

    // Final tag runs assess -> promote -> attest -> release, and skips candidate-security.
    let final_ok = super::release_preflight::results(&vars, "v0.1.1", false, |_| "success");
    assert_eq!(final_ok["candidate-security"], "skipped");
    for job in ["stage", "assess", "promote", "attest", "release"] {
        assert_eq!(final_ok[job], "success", "final tag must run {job}");
    }

    // Failed assessment blocks promote, attest, and release.
    let assess_failed = super::release_preflight::results(&vars, "v0.1.1", false, |job| {
        if job == "assess" {
            "failure"
        } else {
            "success"
        }
    });
    for job in ["promote", "attest", "release"] {
        assert_eq!(
            assess_failed[job], "skipped",
            "failed assessment must skip {job}"
        );
    }

    // Failed promotion blocks attest and release.
    let promote_failed = super::release_preflight::results(&vars, "v0.1.1", false, |job| {
        if job == "promote" {
            "failure"
        } else {
            "success"
        }
    });
    for job in ["attest", "release"] {
        assert_eq!(
            promote_failed[job], "skipped",
            "failed promotion must skip {job}"
        );
    }
}

#[test]
fn ci_image_pruning_preserves_staged_release_indexes_and_their_platforms() {
    let workflow = images_workflow();
    let script = step_run(
        &workflow,
        "prune",
        "Delete per-commit images older than the latest commits",
    );

    let root = tempfile::tempdir().unwrap();
    let bin = root.path().join("bin");
    fs::create_dir(&bin).unwrap();

    // Build 12 commits: commits 03..12 are the latest 10 kept commits;
    // commit 01 is stale and unreferenced; commit 02 is older than cutoff
    // but referenced by staged RC index hermes-v0.1.1-rc.1.
    let mut versions = Vec::new();
    let mut id: u64 = 1;
    let commit_sha = |n: u8| format!("{n:02x}").repeat(20);
    let plat_digest = |n: u8, arch: &str| {
        let byte = if arch == "arm64" { n + 100 } else { n + 150 };
        format!("sha256:{}", format!("{byte:02x}").repeat(32))
    };

    for n in 1u8..=12 {
        let sha = commit_sha(n);
        let ts = format!("2026-12-{n:02}T00:00:00Z");
        for arch in ["arm64", "amd64"] {
            let dg = plat_digest(n, arch);
            let hex = dg.strip_prefix("sha256:").unwrap();
            versions.push(json!({
                "id": id,
                "name": dg,
                "created_at": ts,
                "metadata": {"container": {"tags": [format!("hermes-{sha}-{arch}")]}}
            }));
            id += 1;
            versions.push(json!({
                "id": id,
                "name": format!("sha256:{}", format!("{:02x}", n + 200).repeat(32)),
                "created_at": ts,
                "metadata": {"container": {"tags": [format!("sbom-{hex}")]}}
            }));
            id += 1;
        }
    }
    // Staged RC index created at day 02 (older than cutoff day 03) referencing commit 02's platforms.
    let rc_index_digest = format!("sha256:{}", "aa".repeat(32));
    let rc_index_id = id;
    versions.push(json!({
        "id": rc_index_id,
        "name": rc_index_digest,
        "created_at": "2026-12-02T01:00:00Z",
        "metadata": {"container": {"tags": ["hermes-v0.1.1-rc.1"]}}
    }));
    fs::write(
        root.path().join("versions-api.json"),
        serde_json::to_vec(&versions).unwrap(),
    )
    .unwrap();

    let rc_index_raw = json!({
        "schemaVersion": 2,
        "mediaType": "application/vnd.oci.image.index.v1+json",
        "manifests": [
            {"digest": plat_digest(2, "arm64"), "platform": {"os": "linux", "architecture": "arm64"}},
            {"digest": plat_digest(2, "amd64"), "platform": {"os": "linux", "architecture": "amd64"}}
        ]
    });
    fs::write(
        root.path().join("rc-index.json"),
        serde_json::to_vec(&rc_index_raw).unwrap(),
    )
    .unwrap();

    write_executable(
        &bin.join("gh"),
        r#"#!/bin/sh
set -eu
if [ "$1" = "api" ] && [ "$2" = "--paginate" ]; then
  jq_expr=""
  while [ $# -gt 0 ]; do
    if [ "$1" = "--jq" ]; then jq_expr=$2; shift 2; else shift; fi
  done
  jq "$jq_expr" "$FIXTURE/versions-api.json"
  exit 0
fi
if [ "$1" = "api" ] && [ "$2" = "--silent" ] && [ "$3" = "-X" ] && [ "$4" = "DELETE" ]; then
  echo "${5##*/}" >> "$FIXTURE/deleted.log"
  exit 0
fi
exit 2
"#,
    );

    write_executable(
        &bin.join("docker"),
        r#"#!/bin/sh
set -eu
case "$1" in
  login) exec cat > /dev/null ;;
  logout) exit 0 ;;
esac
if [ "${FAIL_INSPECT:-0}" = "1" ]; then
  echo "registry unavailable" >&2
  exit 1
fi
cat "$FIXTURE/rc-index.json"
"#,
    );

    let output = Command::new("/bin/bash")
        .args(["-euo", "pipefail", "-c", &script])
        .env_clear()
        .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
        .env("FIXTURE", root.path())
        .env("GH_TOKEN", "token")
        .env("GITHUB_ACTOR", "pruner")
        .env(
            "PACKAGE",
            "/orgs/NVIDIA/packages/container/nemoclaw%2Fv1-ci",
        )
        .env("KEEP", "10")
        .env("GITHUB_STEP_SUMMARY", root.path().join("summary.md"))
        .current_dir(root.path())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "prune failed: {}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );

    let deleted: Vec<u64> = fs::read_to_string(root.path().join("deleted.log"))
        .unwrap_or_default()
        .lines()
        .map(|l| l.parse().unwrap())
        .collect();
    for stale_id in 1..=4 {
        assert!(
            deleted.contains(&stale_id),
            "stale unreferenced version {stale_id} should be deleted: {deleted:?}"
        );
    }
    for protected_id in [5, 6, 7, 8, rc_index_id] {
        assert!(
            !deleted.contains(&protected_id),
            "staged release version {protected_id} must NOT be deleted: {deleted:?}"
        );
    }

    // If inspecting a staged release index fails, prune fails safe and deletes nothing.
    let _ = fs::remove_file(root.path().join("deleted.log"));
    let fail_safe = Command::new("/bin/bash")
        .args(["-euo", "pipefail", "-c", &script])
        .env_clear()
        .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
        .env("FIXTURE", root.path())
        .env("FAIL_INSPECT", "1")
        .env("GH_TOKEN", "token")
        .env("GITHUB_ACTOR", "pruner")
        .env(
            "PACKAGE",
            "/orgs/NVIDIA/packages/container/nemoclaw%2Fv1-ci",
        )
        .env("KEEP", "10")
        .env("GITHUB_STEP_SUMMARY", root.path().join("summary.md"))
        .current_dir(root.path())
        .output()
        .unwrap();
    assert!(fail_safe.status.success());
    assert!(
        !root.path().join("deleted.log").exists(),
        "prune must delete nothing when it cannot inspect a staged release index"
    );
}

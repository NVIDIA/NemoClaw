// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
mod assessment_cli;
#[cfg(feature = "sdk")]
mod platform;
mod run_ci;
use clap::{Parser, Subcommand};
use nemoclaw_build::download::{Artifact, download};
#[cfg(feature = "sdk")]
use nemoclaw_sdk::bundle::{self, Manifest};
use serde::Deserialize;
use sha2::{Digest, Sha256};
#[cfg(feature = "sdk")]
use std::collections::BTreeMap;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
#[derive(Parser)]
struct Cli {
    #[command(subcommand)]
    command: Action,
}
#[derive(Subcommand)]
enum Action {
    /// Assess saved release SBOMs without authorizing or publishing a release.
    ReleaseAssess {
        #[command(flatten)]
        inputs: assessment_cli::Inputs,
        #[arg(long, value_enum, default_value = "text")]
        format: AssessmentFormat,
    },
    /// Freshly assess and bind private release evidence; never publish anything.
    ReleaseGate(assessment_cli::GateArgs),
    /// Verify index and platform digests against the expected release inventory.
    ReleaseVerifyPromotion {
        #[arg(long)]
        expected: PathBuf,
        #[arg(long)]
        actual: PathBuf,
    },
    /// Select the latest published stable v0.1 patch for monitoring.
    ReleaseMonitorPlan {
        #[arg(long)]
        releases: PathBuf,
    },
    /// Print the versions and digests that a deployment of the release uses.
    ReleasePins {
        #[arg(long)]
        versions: PathBuf,
        #[arg(long)]
        inventory: PathBuf,
        #[arg(long)]
        tag: String,
        /// Directory of the release's verified agent .metadata.json bundles.
        #[cfg(feature = "sdk")]
        #[arg(long)]
        agent_metadata: Option<PathBuf>,
    },
    /// Validate the candidate's inert image catalog with the trusted controller.
    ReleaseCatalog {
        #[arg(long)]
        catalog: PathBuf,
        #[arg(long)]
        candidate_revision: String,
        #[arg(long)]
        source_revision: String,
    },
    /// Expand release-evidence.json with a public artifact-readiness summary.
    ReleaseEvidence {
        #[command(subcommand)]
        action: ReleaseEvidenceAction,
    },
    /// Check public release metadata and immutable monitoring inputs.
    ReleaseMonitorVerify {
        #[arg(long)]
        release_id: u64,
        /// Local gate.json after verification of the tag workflow attestation.
        #[arg(long)]
        receipt: PathBuf,
        #[arg(long)]
        tag: String,
        #[arg(long)]
        release_metadata: PathBuf,
        #[arg(long)]
        inventory: PathBuf,
        #[arg(long)]
        sboms: PathBuf,
    },
    /// Print the support section that opens the release notes of TAG, with
    /// repository links at the tag, or check that a release body carries it.
    #[cfg(feature = "sdk")]
    ReleaseNotes {
        #[arg(long)]
        tag: String,
        /// The checkout of the tagged revision.
        #[arg(long, default_value = ".")]
        root: PathBuf,
        /// A release body to check for the section instead of printing it.
        #[arg(long)]
        check: Option<PathBuf>,
    },
    /// Render repository Markdown into Fern pages and check local links.
    #[cfg(feature = "sdk")]
    Docs {
        /// Check generated output without changing it.
        #[arg(long)]
        check: bool,
        /// Immutable source revision for repository links (defaults to HEAD).
        #[arg(long)]
        revision: Option<String>,
    },
    /// Validate or publish documentation with the pinned Fern CLI.
    #[cfg(feature = "sdk")]
    Fern {
        #[command(subcommand)]
        action: FernAction,
    },
    /// Generate the configuration schema and reference, or check them for drift.
    #[cfg(feature = "sdk")]
    Schema {
        #[arg(long)]
        check: bool,
    },
    #[cfg(feature = "sdk")]
    Bundle {
        #[arg(long)]
        platform: Option<String>,
        /// Assemble the release executables already in `target/TARGET/release`,
        /// such as those `cargo ci bundle --executables` compiled, without
        /// compiling them; this needs neither the pinned toolchain nor protoc.
        #[arg(long)]
        prebuilt: bool,
    },
    /// Record the hashes of a bundle's files in its manifest after signing
    /// changed them, leaving the rest of the manifest as it was.
    #[cfg(feature = "sdk")]
    Reseal {
        /// The bundle directory, such as `dist/PLATFORM`.
        directory: PathBuf,
    },
    /// Run this platform's `CI / Bundle` steps, or one named step.
    ///
    /// Build this command without default features (`cargo ci`), so it can
    /// install the pinned Protocol Buffers compiler before anything needs it.
    Ci {
        /// One step: tools, fmt, clippy, build, test, schema, bundle, contract,
        /// or integration. Steps run only when named: archive, live-images,
        /// live-docker, and live-kind.
        step: Option<String>,
        /// Override the detected PR base (fallback: origin/v1), including local edits.
        #[arg(long, conflicts_with_all = ["step", "partition", "archive_file", "images", "images_commit", "hcl_cases"])]
        base: Option<String>,
        /// Run every local check without impact analysis or PR discovery.
        #[arg(long, conflicts_with_all = ["base", "step", "partition", "archive_file", "images", "images_commit", "hcl_cases"])]
        full: bool,
        /// Print the selected steps and their plan as JSON without running checks.
        #[arg(long, conflicts_with_all = ["step", "partition", "archive_file", "images", "images_commit", "hcl_cases"])]
        dry_run: bool,
        /// Nextest partition for an explicitly selected test, contract, or integration run (for example slice:1/2).
        #[arg(long)]
        partition: Option<String>,
        /// Run contract, integration, or live tests from a nextest archive instead of compiling them.
        #[arg(long)]
        archive_file: Option<PathBuf>,
        /// Load the live suites' images from this `ci live-images` archive
        /// instead of building them.
        #[arg(long)]
        images: Option<PathBuf>,
        /// Pull the live suites' images that this `v1` commit pushed to the
        /// per-commit package instead of building them.
        #[arg(long)]
        images_commit: Option<String>,
        /// Run only these comma-separated live HCL cases, each of which must run
        /// in the named live suite; empty runs none. Without it, the suite runs
        /// every case placed on it.
        #[arg(long, value_name = "CASES")]
        hcl_cases: Option<String>,
        /// With `bundle`, compile only these comma-separated bundle executables,
        /// without the build tool or assembly, so that CI can compile parts of
        /// a bundle on separate runners for `bundle --prebuilt` to assemble.
        #[arg(long, value_name = "EXECUTABLES")]
        executables: Option<String>,
    },
    /// Build agent images with their installed Fabric metadata, or qualify them.
    Images {
        #[command(subcommand)]
        action: ImageAction,
    },
    /// Select expensive validation from changes since a base revision.
    ///
    /// `plan` writes JSON decisions with reasons. Single workflows write
    /// `WORKFLOW=true` or `WORKFLOW=false`, with reasons on standard error.
    /// Analysis failures select all requested checks.
    Changes {
        workflow: ChangedWorkflow,
        /// Include staged, unstaged, and untracked files in the validation plan.
        #[arg(long)]
        worktree: bool,
        /// Base revision, such as the pull request base commit.
        #[arg(long, required_unless_present = "all")]
        base: Option<String>,
        /// With `cases`, select every case without analysis, as for `v1` pushes.
        #[arg(long, conflicts_with = "base")]
        all: bool,
        /// With `cases`, also select this live HCL case, such as a reviewed
        /// recommendation. Repeat for more cases.
        #[arg(long = "add", value_name = "CASE")]
        add: Vec<String>,
    },
    /// Report a platform's whole contract or integration suite from its
    /// partitions' JUnit artifacts, and add the report to the GitHub job
    /// summary. On the Linux CI runners, fail when a test binary exceeds its
    /// budget.
    SuiteTiming {
        /// The step: contract or integration.
        step: String,
        /// Directory holding the downloaded STEP-PLATFORM-SHARD-ATTEMPT
        /// artifacts, one subdirectory each.
        directory: PathBuf,
        #[arg(long)]
        platform: String,
        /// The shards CI ran, as a JSON list such as [1, 2].
        #[arg(long)]
        shards: String,
    },
    /// Check that no executable under DIRECTORY needs a newer glibc than the
    /// minimum, as CI does after building a Linux bundle.
    CheckGlibc {
        /// The oldest glibc the executables must run on, such as 2.35.
        #[arg(long)]
        minimum: String,
        directory: PathBuf,
    },
}
#[derive(Clone, clap::ValueEnum)]
enum AssessmentFormat {
    Text,
    Json,
    Sarif,
}
#[derive(Clone, clap::ValueEnum)]
enum ChangedWorkflow {
    /// All expensive validation, as JSON decisions with reasons.
    Plan,
    /// `CI / Images`.
    Images,
    /// The live suites: `E2E Docker tests` and `E2E Kubernetes (kind) tests`.
    Live,
    /// The `v1` commit whose pushed images the live suites can pull, or none.
    LiveImages,
    /// The live HCL cases that the changes since the merge base with the base
    /// revision affect, as JSON with the analyzed commit and each case's reason.
    Cases,
}
#[derive(Subcommand)]
enum ReleaseEvidenceAction {
    /// Expand release-evidence.json with artifact_readiness from an allowlisted
    /// non-scanning JSON input and optionally render the Markdown summary.
    Record {
        /// Path to release-evidence.json written by record-cli-signing.sh.
        #[arg(long)]
        evidence: PathBuf,
        /// Path to allowlisted non-scanning readiness input JSON.
        #[arg(long)]
        input: PathBuf,
        /// Optional SHA256SUMS file to verify archive and installer checksums against.
        #[arg(long)]
        sha256sums: Option<PathBuf>,
        /// Output path for expanded release-evidence.json (defaults to --evidence).
        #[arg(long)]
        output: Option<PathBuf>,
        /// Optional path to write the rendered public-safe Markdown summary.
        #[arg(long)]
        summary: Option<PathBuf>,
        /// Exit nonzero unless artifact_readiness.status is passed or pending.
        #[arg(long)]
        require_staged_ready: bool,
    },
    /// Update attestation verification status in release-evidence.json before publication.
    UpdateAttestations {
        /// Path to expanded release-evidence.json with appended attestation checks.
        #[arg(long)]
        evidence: PathBuf,
        /// Expected GitHub repository (owner/name).
        #[arg(long)]
        repository: String,
        /// Expected release tag.
        #[arg(long)]
        version: String,
        /// Expected candidate commit SHA.
        #[arg(long)]
        commit: String,
        /// Expected trusted controller commit SHA.
        #[arg(long)]
        controller_revision: String,
        /// Path to SHA256SUMS verified alongside the attested archives.
        #[arg(long)]
        sha256sums: PathBuf,
        /// Result of the attestation workflow job (for example success).
        #[arg(long)]
        attest_result: String,
        /// Output path for updated release-evidence.json (defaults to --evidence).
        #[arg(long)]
        output: Option<PathBuf>,
        /// Optional path to write the rendered public-safe Markdown summary.
        #[arg(long)]
        summary: Option<PathBuf>,
        /// Exit nonzero unless artifact_readiness.status is passed.
        #[arg(long)]
        require_passed: bool,
    },
    /// Render the public-safe Markdown summary from an expanded release-evidence.json.
    RenderSummary {
        /// Path to expanded release-evidence.json.
        #[arg(long)]
        evidence: PathBuf,
        /// Optional output path (defaults to stdout).
        #[arg(long)]
        output: Option<PathBuf>,
    },
}
#[cfg(feature = "sdk")]
#[derive(Subcommand)]
enum FernAction {
    /// Generate pages, check the schema and links, and validate Fern without publishing.
    Check,
    /// Check, then start Fern's local server.
    Dev,
    /// Publish an isolated preview; needs FERN_TOKEN.
    Preview {
        #[arg(long)]
        id: String,
    },
    /// Delete an isolated preview; needs FERN_TOKEN.
    Delete {
        #[arg(long)]
        id: String,
    },
    /// Delete previews of v1 pull requests merged by a commit; needs gh and FERN_TOKEN.
    DeleteMerged {
        #[arg(long)]
        repository: String,
        #[arg(long)]
        commit: String,
    },
    /// Create or update a pull request's preview comment; needs gh.
    Comment {
        #[arg(long)]
        repository: String,
        #[arg(long)]
        pull_request: u64,
        #[arg(long)]
        url: String,
    },
    /// Publish only the v1 Product to official staging; needs FERN_TOKEN.
    Staging,
    /// Publish only the v1 Product from a final v1 release tag; needs FERN_TOKEN.
    Public,
}
#[derive(Subcommand)]
enum ImageAction {
    /// Build Bake targets (for example `agents`, `dummy`, or `openclaw`) and label them.
    Build {
        /// linux/arm64 or linux/amd64; must match the Docker host.
        #[arg(long)]
        platform: String,
        /// Import each target's BuildKit layers from GitHub Actions' cache,
        /// under SCOPE-TARGET-ARCH. Buildx reads the cache service from
        /// ACTIONS_RUNTIME_TOKEN and ACTIONS_RESULTS_URL, and builds without
        /// the cache when they are unset.
        #[arg(long, value_name = "SCOPE")]
        gha_cache: Option<String>,
        /// Also save each target's layers, including its builder stages, to
        /// the --gha-cache scope.
        #[arg(long, requires = "gha_cache")]
        save_gha_cache: bool,
        #[arg(required = true)]
        targets: Vec<String>,
    },
    /// Download the remote files that image builds copy, as versions.json pins
    /// them, into .build/image-sources, where docker-bake.hcl reads them.
    /// `images build` does this itself; run it before `docker buildx bake`.
    Fetch,
    /// Run the reference image's runtime contract: NemoClaw's test adapter through fabric-agent-ctl, offline.
    Qualify {
        #[arg(required = true)]
        images: Vec<String>,
    },
    /// Print each live HCL case's model runtime images as JSON: the Bake
    /// targets to build before the case runs, read from its document.
    Runtimes,
    /// Write the metadata bundle a Kubernetes sandbox names in image.metadata.
    ExportMetadata {
        /// A local image, by tag or digest, or with --registry an image in a
        /// registry, as HOST/REPOSITORY@sha256:DIGEST. Its bundle covers every
        /// Linux platform it lists.
        image: String,
        /// Read IMAGE from its registry instead of the local Docker engine.
        /// NEMOCLAW_REGISTRY_USERNAME and NEMOCLAW_REGISTRY_PASSWORD, when set,
        /// answer the registry's token challenge.
        #[arg(long)]
        registry: bool,
        /// With --registry, the exact bytes of IMAGE's index when the registry
        /// holds only the platforms it lists, as `docker buildx imagetools
        /// create --dry-run` prints it, without the final newline.
        #[arg(long, requires = "registry")]
        root: Option<PathBuf>,
        /// Where to write the bundle; refuses an existing file.
        #[arg(long)]
        output: PathBuf,
    },
}
#[derive(Deserialize)]
struct Pins {
    rust: String,
    protobuf: String,
    nextest: String,
    #[cfg(feature = "sdk")]
    opentofu: String,
    #[cfg(feature = "sdk")]
    #[serde(rename = "dockerProvider")]
    docker_provider: String,
    #[cfg(feature = "sdk")]
    #[serde(rename = "helmProvider")]
    helm_provider: String,
    #[cfg(feature = "sdk")]
    #[serde(rename = "openshellNotices")]
    openshell_notices: BTreeMap<String, Artifact>,
    platforms: std::collections::BTreeMap<String, std::collections::BTreeMap<String, Artifact>>,
    /// Pinned OpenShell images; the Docker live tests pull these.
    #[serde(default)]
    images: std::collections::BTreeMap<String, String>,
}
/// A Cargo command without the variables that `cargo run` set for this tool.
///
/// This works around ring's build script (ring 0.17.14). It declares
/// `cargo:rerun-if-env-changed` for variables that Cargo sets for every build
/// script: CARGO_MANIFEST_DIR, CARGO_PKG_*, and OUT_DIR. The Cargo book says
/// that directive is for global variables such as CC, and that Cargo compares
/// those it names in the environment of the `cargo` process, not the build
/// script's. `cargo ci` runs this tool through `cargo run`, which sets the
/// package variables and, because this package has a build script, OUT_DIR.
/// A Cargo started from here would inherit them, so ring and its dependents,
/// such as rustls, tonic, reqwest, and kube, would be stale for any `cargo`
/// started another way. The docs job's `cargo run -p nemoclaw-build`, for
/// example, recompiled them from the bundle job's cache.
///
/// The list must cover every variable ring tracks that `cargo run` sets. If
/// CI logs show `Dirty ring ...: the env variable ... changed`, add that
/// variable and bump the cache prefixes in `.github/actions/setup-rust`,
/// because caches saved before the change keep the stale artifacts. Remove
/// this once ring stops tracking variables that Cargo sets.
fn cargo() -> Command {
    let mut command = Command::new(std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into()));
    for (name, _) in std::env::vars_os() {
        let Some(name) = name.to_str() else { continue };
        if name == "CARGO_MANIFEST_DIR"
            || name == "CARGO_MANIFEST_PATH"
            || name.starts_with("CARGO_PKG_")
            || name.starts_with("CARGO_BIN_")
            || name == "CARGO_CRATE_NAME"
            || name == "CARGO_PRIMARY_PACKAGE"
            || name == "OUT_DIR"
        {
            command.env_remove(name);
        }
    }
    command
}
fn run_release_evidence(action: &ReleaseEvidenceAction) -> Result<()> {
    use nemoclaw_build::release_evidence::{
        self, ArtifactReadiness, ArtifactReadinessInput, AttestationUpdate, ReadinessStatus,
    };
    match action {
        ReleaseEvidenceAction::Record {
            evidence,
            input,
            sha256sums,
            output,
            summary,
            require_staged_ready,
        } => {
            let evidence_bytes = fs::read(evidence)?;
            let input_bytes = fs::read(input)?;
            let input: ArtifactReadinessInput = serde_json::from_slice(&input_bytes)
                .map_err(|error| format!("invalid release-evidence input: {error}"))?;
            let sums_bytes = sha256sums.as_deref().map(fs::read).transpose()?;
            let (doc, readiness) =
                release_evidence::expand_evidence(&evidence_bytes, &input, sums_bytes.as_deref())?;
            let out_path = output.as_deref().unwrap_or(evidence);
            fs::write(
                out_path,
                format!(
                    "{}
",
                    serde_json::to_string_pretty(&doc)?
                ),
            )?;
            if let Some(summary_path) = summary {
                fs::write(summary_path, release_evidence::render_summary(&readiness))?;
            }
            if *require_staged_ready && !readiness.status.is_staged_acceptable() {
                return Err(format!(
                    "artifact readiness is {}: {}",
                    readiness.status.as_str(),
                    readiness.reasons.join("; ")
                )
                .into());
            }
            Ok(())
        }
        ReleaseEvidenceAction::UpdateAttestations {
            evidence,
            repository,
            version,
            commit,
            controller_revision,
            sha256sums,
            attest_result,
            output,
            summary,
            require_passed,
        } => {
            let evidence_bytes = fs::read(evidence)?;
            let sums_bytes = fs::read(sha256sums)?;
            let update = AttestationUpdate {
                repository,
                version,
                commit,
                controller_revision,
                sha256sums_bytes: &sums_bytes,
                attest_result,
            };
            let (doc, readiness) = release_evidence::update_attestations(&evidence_bytes, &update)?;
            let out_path = output.as_deref().unwrap_or(evidence);
            fs::write(
                out_path,
                format!(
                    "{}
",
                    serde_json::to_string_pretty(&doc)?
                ),
            )?;
            if let Some(summary_path) = summary {
                fs::write(summary_path, release_evidence::render_summary(&readiness))?;
            }
            if *require_passed && readiness.status != ReadinessStatus::Passed {
                return Err(format!(
                    "artifact readiness is {}: {}",
                    readiness.status.as_str(),
                    readiness.reasons.join("; ")
                )
                .into());
            }
            Ok(())
        }
        ReleaseEvidenceAction::RenderSummary { evidence, output } => {
            let value: serde_json::Value = serde_json::from_slice(&fs::read(evidence)?)?;
            let readiness: ArtifactReadiness = serde_json::from_value(
                value
                    .get("artifact_readiness")
                    .cloned()
                    .ok_or("release-evidence.json has no artifact_readiness section")?,
            )?;
            let rendered = release_evidence::render_summary(&readiness);
            match output {
                Some(path) => fs::write(path, rendered)?,
                None => print!("{rendered}"),
            }
            Ok(())
        }
    }
}
fn run(command: &mut Command) -> Result<()> {
    if !command
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()?
        .success()
    {
        return Err("build command failed".into());
    }
    Ok(())
}
#[cfg(feature = "sdk")]
fn sources() -> Result<Vec<(String, Vec<u8>)>> {
    Ok(nemoclaw_build::source_inputs(Path::new("."))?)
}
/// The packages whose release executables a bundle ships.
const BUNDLE_PACKAGES: [&str; 4] = [
    "nemoclaw-cli",
    "nemoclaw-provider",
    "openshell-provider",
    "fabric-provider",
];
/// The bundle's executables, which those packages build.
const BUNDLE_EXECUTABLES: [&str; 6] = [
    "nemoclaw",
    "terraform-provider-openshell",
    "terraform-provider-fabric",
    "terraform-provider-vllm",
    "terraform-provider-ollama",
    "terraform-provider-host",
];
fn target(platform: &str) -> Result<&'static str> {
    Ok(match platform {
        "linux_arm64" => "aarch64-unknown-linux-gnu",
        "linux_amd64" => "x86_64-unknown-linux-gnu",
        "darwin_arm64" => "aarch64-apple-darwin",
        "darwin_amd64" => "x86_64-apple-darwin",
        "windows_amd64" => "x86_64-pc-windows-msvc",
        _ => return Err("unsupported platform".into()),
    })
}
/// Compile the bundle's release executables, or only those named. Cargo
/// resolves features for every bundle package either way, so that a part of
/// the bundle compiles its dependencies as the whole bundle does and reuses
/// their cached builds.
fn build(
    executables: &[&str],
    target: &str,
    version: &str,
    configure: &dyn Fn(&mut Command),
) -> Result<()> {
    let root = std::env::current_dir()?;
    let mut command = cargo();
    configure(&mut command);
    command.args([
        "build",
        "--locked",
        "--release",
        "--target",
        target,
        "--timings",
    ]);
    for package in BUNDLE_PACKAGES {
        command.args(["-p", package]);
    }
    for executable in executables {
        command.args(["--bin", executable]);
    }
    command
        .env_remove("CARGO_ENCODED_RUSTFLAGS")
        .env("CARGO_TARGET_DIR", root.join("target"))
        .env("NEMOCLAW_BUNDLE_VERSION", version)
        .env(
            "RUSTFLAGS",
            format!("--remap-path-prefix={}=/workspace", root.display()),
        );
    run(&mut command)
}
#[cfg(feature = "sdk")]
fn executable(path: &Path, bytes: &[u8]) -> Result<()> {
    fs::write(path, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}
#[cfg(feature = "sdk")]
async fn bundle(pins: &Pins, platform: &str, prebuilt: bool) -> Result<()> {
    let artifact = pins
        .platforms
        .get(platform)
        .and_then(|p| p.get("tofu"))
        .ok_or("missing platform pin")?;
    let bytes = download(artifact).await?;
    let binary = nemoclaw_build::extract_tofu(&bytes, platform.starts_with("windows"))?;
    let docker_archive = download(
        pins.platforms
            .get(platform)
            .and_then(|p| p.get("dockerProvider"))
            .ok_or("missing Docker provider platform pin")?,
    )
    .await?;
    let helm_archive = download(
        pins.platforms
            .get(platform)
            .and_then(|p| p.get("helmProvider"))
            .ok_or("missing Helm provider platform pin")?,
    )
    .await?;
    let source = nemoclaw_build::BUILDER_SOURCE_VERSION;
    nemoclaw_build::verify_source_version(source, &sources()?)?;
    // Prebuilt parts carry the version compiled into their CLI, which a later
    // attempt of the run that assembles them keeps.
    let version = match fs::read_to_string(nemoclaw_build::BUNDLE_VERSION_FILE) {
        Ok(recorded) if prebuilt => {
            let recorded = recorded.trim().to_owned();
            if recorded.is_empty()
                || !recorded
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
            {
                return Err(format!("invalid recorded bundle version {recorded:?}").into());
            }
            recorded
        }
        _ => nemoclaw_build::bundle_version(Path::new("."), source)?,
    };
    let target = target(platform)?;
    if !prebuilt {
        build(&[], target, &version, &|_| {})?;
    }
    nemoclaw_build::verify_source_version(source, &sources()?)?;
    fs::create_dir_all("dist")?;
    let temporary = tempfile::tempdir_in("dist")?;
    let root = temporary.path();
    fs::create_dir_all(root.join("bin"))?;
    fs::create_dir_all(root.join("libexec"))?;
    let openshell = format!("providers/nvidia.github.io/nemoclaw/openshell/{version}/{platform}");
    fs::create_dir_all(root.join(&openshell))?;
    let fabric = format!("providers/nvidia.github.io/nemoclaw/fabric/{version}/{platform}");
    fs::create_dir_all(root.join(&fabric))?;
    // The vllm, ollama, and host providers build from the nemoclaw-provider package.
    let vllm = format!("providers/nvidia.github.io/nemoclaw/vllm/{version}/{platform}");
    fs::create_dir_all(root.join(&vllm))?;
    let ollama = format!("providers/nvidia.github.io/nemoclaw/ollama/{version}/{platform}");
    fs::create_dir_all(root.join(&ollama))?;
    let host = format!("providers/nvidia.github.io/nemoclaw/host/{version}/{platform}");
    fs::create_dir_all(root.join(&host))?;
    let extension = if platform.starts_with("windows") {
        ".exe"
    } else {
        ""
    };
    let tofu = format!("libexec/tofu{extension}");
    executable(&root.join(&tofu), &binary)?;
    let mut manifest = Manifest {
        version: version.clone(),
        rust: pins.rust.clone(),
        opentofu: pins.opentofu.clone(),
        files: BTreeMap::new(),
    };
    for (source, dest) in [
        (
            format!("nemoclaw{extension}"),
            format!("bin/nemoclaw{extension}"),
        ),
        (
            format!("terraform-provider-openshell{extension}"),
            format!("{openshell}/terraform-provider-openshell_v{version}{extension}"),
        ),
        (
            format!("terraform-provider-fabric{extension}"),
            format!("{fabric}/terraform-provider-fabric_v{version}{extension}"),
        ),
        (
            format!("terraform-provider-vllm{extension}"),
            format!("{vllm}/terraform-provider-vllm_v{version}{extension}"),
        ),
        (
            format!("terraform-provider-ollama{extension}"),
            format!("{ollama}/terraform-provider-ollama_v{version}{extension}"),
        ),
        (
            format!("terraform-provider-host{extension}"),
            format!("{host}/terraform-provider-host_v{version}{extension}"),
        ),
    ] {
        fs::copy(
            Path::new("target")
                .join(target)
                .join("release")
                .join(source),
            root.join(&dest),
        )?;
        manifest
            .files
            .insert(dest.clone(), bundle::hash_file(&root.join(dest))?);
    }
    manifest
        .files
        .insert(tofu.clone(), bundle::hash_file(&root.join(tofu))?);
    fs::create_dir_all(root.join("licenses"))?;
    // OpenShell publishes its CLI only for the platforms versions.json pins it on.
    if let Some(pin) = pins
        .platforms
        .get(platform)
        .and_then(|p| p.get("openshell"))
    {
        let archive = download(pin).await?;
        // Extract apart from libexec, so the archive cannot replace libexec/tofu.
        let unpacked = tempfile::tempdir()?;
        let binary = nemoclaw_build::ci::install_openshell(&archive, &unpacked.path().join("cli"))?;
        let name = "libexec/openshell";
        fs::copy(binary, root.join(name))?;
        manifest
            .files
            .insert(name.into(), bundle::hash_file(&root.join(name))?);
        for (name, pin) in &pins.openshell_notices {
            let path = format!("licenses/{name}");
            fs::write(root.join(&path), download(pin).await?)?;
            manifest
                .files
                .insert(path.clone(), bundle::hash_file(&root.join(path))?);
        }
    }
    let license = "licenses/OpenTofu-LICENSE";
    fs::write(
        root.join(license),
        nemoclaw_build::extract_tofu_license(&bytes)?,
    )?;
    manifest
        .files
        .insert(license.into(), bundle::hash_file(&root.join(license))?);
    fs::copy("LICENSE", root.join("LICENSE"))?;
    manifest
        .files
        .insert("LICENSE".into(), bundle::hash_file(&root.join("LICENSE"))?);
    manifest
        .files
        .extend(nemoclaw_build::docker_provider::install(
            root,
            &docker_archive,
            &pins.docker_provider,
            platform,
        )?);
    manifest
        .files
        .extend(nemoclaw_build::helm_provider::install(
            root,
            &helm_archive,
            &pins.helm_provider,
            platform,
        )?);
    nemoclaw_build::schema::add_to_bundle(root, &mut manifest)?;
    nemoclaw_build::verify_source_version(source, &sources()?)?;
    fs::write(
        root.join("manifest.json"),
        serde_json::to_vec_pretty(&manifest)?,
    )?;
    let destination = PathBuf::from("dist").join(platform);
    if destination.exists() {
        fs::remove_dir_all(&destination)?;
    }
    fs::rename(temporary.keep(), &destination)?;
    eprintln!(
        "Verified inputs assembled at {} ({version})",
        destination.display()
    );
    Ok(())
}
/// Signing changes a bundle's executables, and `Bundle::open` refuses files
/// whose hashes differ from the manifest's.
#[cfg(feature = "sdk")]
fn reseal(directory: &Path) -> Result<()> {
    let path = directory.join("manifest.json");
    let mut manifest: Manifest = serde_json::from_slice(&fs::read(&path)?)?;
    for (name, digest) in &mut manifest.files {
        *digest = bundle::hash_file(&directory.join(name))?;
    }
    fs::write(&path, serde_json::to_vec_pretty(&manifest)?)?;
    Ok(())
}
#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    if let Action::ReleasePins {
        versions,
        inventory,
        tag,
        #[cfg(feature = "sdk")]
        agent_metadata,
    } = &cli.command
    {
        let pins =
            nemoclaw_build::release_pins::pins(&fs::read(versions)?, &fs::read(inventory)?, tag)?;
        #[cfg(feature = "sdk")]
        let pins = if let Some(directory) = agent_metadata {
            nemoclaw_build::release_pins::with_agent_metadata(&pins, directory)?
        } else {
            pins
        };
        println!("{pins}");
        return Ok(());
    }
    if let Action::ReleaseCatalog {
        catalog,
        candidate_revision,
        source_revision,
    } = &cli.command
    {
        let catalog = assessment_cli::catalog(catalog, candidate_revision, source_revision)?;
        println!("{}", serde_json::to_string(&catalog)?);
        return Ok(());
    }
    if let Action::ReleaseEvidence { action } = &cli.command {
        return run_release_evidence(action);
    }
    if let Action::ReleaseMonitorPlan { releases } = &cli.command {
        match assessment_cli::monitor_plan(releases) {
            Ok(releases) => println!("{}", serde_json::json!({"include":releases})),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(3);
            }
        }
        return Ok(());
    }
    if let Action::ReleaseMonitorVerify {
        release_id,
        receipt,
        tag,
        release_metadata,
        inventory,
        sboms,
    } = &cli.command
    {
        let verification = assessment_cli::monitor_verify(
            *release_id,
            tag,
            release_metadata,
            receipt,
            inventory,
            sboms,
        );
        if let Err(error) = &verification {
            eprintln!("{error}");
        }
        let verified = verification.is_ok();
        println!(
            "{}",
            serde_json::json!({"verified":verified,"publication_authorized":false})
        );
        std::process::exit(if verified { 0 } else { 3 });
    }
    if let Action::ReleaseGate(args) = &cli.command {
        let status = assessment_cli::gate(args).unwrap_or_else(|error| {
            eprintln!("{error}");
            nemoclaw_build::release_assessment::Status::Incomplete
        });
        println!(
            "{}",
            serde_json::json!({"status": status, "publication_authorized":false})
        );
        std::process::exit(assessment_cli::exit_code(status));
    }
    if let Action::ReleaseVerifyPromotion { expected, actual } = &cli.command {
        let valid = assessment_cli::verify_promotion(expected, actual).is_ok();
        println!(
            "{}",
            serde_json::json!({"verified":valid, "publication_authorized":false})
        );
        std::process::exit(if valid { 0 } else { 3 });
    }
    if let Action::ReleaseAssess { inputs, format } = cli.command {
        use nemoclaw_build::release_assessment::{self, Assessment};
        let result = inputs.assess().map(|(_, assessment)| assessment);
        let assessment = result.unwrap_or_else(Assessment::incomplete);
        match format {
            AssessmentFormat::Text => {
                print!("{}", release_assessment::report::text(&assessment));
            }
            AssessmentFormat::Json => {
                serde_json::to_writer_pretty(std::io::stdout().lock(), &assessment)?;
                println!();
            }
            AssessmentFormat::Sarif => {
                serde_json::to_writer_pretty(
                    std::io::stdout().lock(),
                    &release_assessment::sarif::document(&assessment),
                )?;
                println!();
            }
        }
        std::process::exit(assessment_cli::exit_code(assessment.status));
    }
    #[cfg(feature = "sdk")]
    if let Action::ReleaseNotes { tag, root, check } = &cli.command {
        use nemoclaw_build::release_notes;
        let section = release_notes::support(root, tag)?;
        match check {
            Some(body) => release_notes::check(&fs::read_to_string(body)?, &section, tag)?,
            None => print!("{section}"),
        }
        return Ok(());
    }
    #[cfg(feature = "sdk")]
    if let Action::Docs { check, revision } = cli.command {
        return nemoclaw_build::docs::generate(Path::new("."), check, revision.as_deref());
    }
    #[cfg(feature = "sdk")]
    if let Action::Fern { action } = cli.command {
        use nemoclaw_build::fern;
        let root = Path::new(".");
        return match action {
            FernAction::Check => fern::check(root),
            FernAction::Dev => fern::dev(root),
            FernAction::Preview { id } => fern::preview(root, &id).map(|url| println!("{url}")),
            FernAction::Delete { id } => fern::delete(root, &id),
            FernAction::DeleteMerged { repository, commit } => {
                fern::delete_merged(root, &repository, &commit)
            }
            FernAction::Comment {
                repository,
                pull_request,
                url,
            } => fern::comment(&repository, pull_request, &url),
            FernAction::Staging => fern::staging(root),
            FernAction::Public => fern::public(root, &fern::Release::from_environment()),
        }
        .map_err(Into::into);
    }
    #[cfg(feature = "sdk")]
    if let Action::Reseal { directory } = &cli.command {
        return reseal(directory);
    }
    #[cfg(feature = "sdk")]
    if let Action::Schema { check } = cli.command {
        return nemoclaw_build::schema::generate(Path::new("."), check).map_err(Into::into);
    }
    #[cfg(feature = "sdk")]
    if matches!(cli.command, Action::Bundle { .. })
        && nemoclaw_build::source_version(&sources()?) != nemoclaw_build::BUILDER_SOURCE_VERSION
    {
        return Err("build tool source inputs changed; rebuild with cargo run --locked -p nemoclaw-build -- bundle".into());
    }
    if let Action::Images { action } = cli.command {
        let root = Path::new(".");
        return match action {
            ImageAction::Build {
                platform,
                gha_cache,
                save_gha_cache,
                targets,
            } => {
                nemoclaw_build::images::fetch_sources(root).await?;
                nemoclaw_build::images::check_image_store()?;
                let cache = gha_cache.map(|scope| nemoclaw_build::images::GhaCache {
                    scope,
                    save: save_gha_cache,
                });
                nemoclaw_build::images::build(root, &platform, &targets, cache.as_ref())
            }
            ImageAction::Fetch => nemoclaw_build::images::fetch_sources(root).await,
            ImageAction::Runtimes => {
                nemoclaw_build::hcl_cases::runtimes(root).and_then(|runtimes| {
                    let runtimes = serde_json::to_string(&runtimes).map_err(|e| e.to_string())?;
                    println!("{runtimes}");
                    Ok(())
                })
            }
            ImageAction::Qualify { images } => images.iter().try_for_each(|image| {
                eprintln!("Qualifying {image}");
                nemoclaw_build::images::qualify(image)
            }),
            ImageAction::ExportMetadata {
                image,
                registry: false,
                output,
                ..
            } => nemoclaw_build::images::export_metadata(&image, &output),
            ImageAction::ExportMetadata {
                image,
                registry: true,
                root,
                output,
            } => {
                let credentials = std::env::var("NEMOCLAW_REGISTRY_USERNAME")
                    .ok()
                    .zip(std::env::var("NEMOCLAW_REGISTRY_PASSWORD").ok());
                let bundle = match root {
                    Some(root) => {
                        let root = std::fs::read(&root)
                            .map_err(|error| format!("cannot read {}: {error}", root.display()))?;
                        nemoclaw_build::images::unpushed_registry_metadata(
                            &image,
                            &root,
                            credentials,
                        )
                        .await?
                    }
                    None => nemoclaw_build::images::registry_metadata(&image, credentials).await?,
                };
                nemoclaw_build::images::write_bundle(&bundle, &output)
            }
        }
        .map_err(Into::into);
    }
    if let Action::CheckGlibc { minimum, directory } = &cli.command {
        let minimum = nemoclaw_build::glibc::parse_minimum(minimum)?;
        return nemoclaw_build::glibc::check(directory, minimum).map_err(Into::into);
    }
    if let Action::SuiteTiming {
        step,
        directory,
        platform,
        shards,
    } = &cli.command
    {
        let step = nemoclaw_build::ci::Step::parse(step)
            .filter(|step| nemoclaw_build::ci::Step::BUNDLED.contains(step))
            .ok_or("the step must be contract or integration")?;
        let shards: Vec<u32> = serde_json::from_str(shards)
            .map_err(|error| format!("--shards must be a JSON list of numbers: {error}"))?;
        return run_ci::report_partitioned_suite(step, directory, platform, &shards);
    }
    if let Action::Changes {
        workflow,
        base,
        all,
        worktree,
        add,
    } = &cli.command
    {
        if (*all || !add.is_empty()) && !matches!(workflow, ChangedWorkflow::Cases) {
            return Err("--all and --add require changes cases".into());
        }
        if *worktree && !matches!(workflow, ChangedWorkflow::Plan) {
            return Err("--worktree requires changes plan".into());
        }
        if matches!(workflow, ChangedWorkflow::Cases) {
            let selection = nemoclaw_build::changes::cases(Path::new("."), base.as_deref(), add)?;
            println!("{}", serde_json::to_string_pretty(&selection)?);
            return Ok(());
        }
        let base = base.as_deref().expect("clap requires --base without --all");
        if matches!(workflow, ChangedWorkflow::Plan) {
            let plan = nemoclaw_build::changes::plan(Path::new("."), base, *worktree);
            println!("{}", serde_json::to_string_pretty(&plan)?);
            return Ok(());
        }
        if matches!(workflow, ChangedWorkflow::LiveImages) {
            let (commit, reason) =
                nemoclaw_build::changes::live_images(Path::new("."), base, |reference| {
                    Command::new("docker")
                        .args(["buildx", "imagetools", "inspect", reference])
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status()
                        .is_ok_and(|status| status.success())
                });
            eprintln!("{reason}");
            println!("live-images={}", commit.unwrap_or_default());
            return Ok(());
        }
        let (workflow, name) = match workflow {
            ChangedWorkflow::Plan | ChangedWorkflow::LiveImages | ChangedWorkflow::Cases => {
                unreachable!()
            }
            ChangedWorkflow::Images => (nemoclaw_build::changes::Workflow::Images, "images"),
            ChangedWorkflow::Live => (nemoclaw_build::changes::Workflow::Live, "live"),
        };
        let decision = nemoclaw_build::changes::decide(Path::new("."), base, workflow);
        eprintln!("{}", decision.reason);
        println!("{name}={}", decision.run);
        return Ok(());
    }
    if let Action::Ci {
        step,
        partition,
        archive_file,
        images,
        images_commit,
        hcl_cases,
        base,
        full,
        dry_run,
        executables,
    } = &cli.command
    {
        if hcl_cases.is_some() && !matches!(step.as_deref(), Some("live-docker" | "live-kind")) {
            return Err("--hcl-cases requires ci live-docker or live-kind".into());
        }
        let executables: Option<Vec<&str>> = match executables.as_deref() {
            None => None,
            Some(_) if step.as_deref() != Some("bundle") => {
                return Err("--executables requires ci bundle".into());
            }
            Some(list) => {
                let executables: Vec<&str> = list.split(',').map(str::trim).collect();
                if !executables
                    .iter()
                    .all(|executable| BUNDLE_EXECUTABLES.contains(executable))
                {
                    return Err(format!(
                        "--executables takes only the bundle's executables: {}",
                        BUNDLE_EXECUTABLES.join(", ")
                    )
                    .into());
                }
                Some(executables)
            }
        };
        let hcl_cases: Option<Vec<String>> = hcl_cases.as_deref().map(|cases| {
            cases
                .split(',')
                .map(str::trim)
                .filter(|case| !case.is_empty())
                .map(str::to_owned)
                .collect()
        });
        if partition.is_some()
            && !matches!(step.as_deref(), Some("test" | "contract" | "integration"))
        {
            return Err("--partition requires ci test, contract, or integration".into());
        }
        if archive_file.is_some()
            && !matches!(
                step.as_deref(),
                Some("contract" | "integration" | "live-docker" | "live-kind")
            )
        {
            return Err(
                "--archive-file requires ci contract, integration, live-docker, or live-kind"
                    .into(),
            );
        }
        if images.is_some() && !matches!(step.as_deref(), Some("live-docker" | "live-kind")) {
            return Err("--images requires ci live-docker or live-kind".into());
        }
        if let Some(commit) = images_commit {
            if !matches!(step.as_deref(), Some("live-docker" | "live-kind")) {
                return Err("--images-commit requires ci live-docker or live-kind".into());
            }
            if images.is_some() {
                return Err("--images and --images-commit are alternatives".into());
            }
            if commit.len() != 40
                || !commit
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
            {
                return Err("--images-commit must be a full lowercase commit hash".into());
            }
        }
        let plan = if *full {
            Some(nemoclaw_build::changes::Plan::full("explicit --full"))
        } else if step.is_none() {
            let (base, reason) = match base {
                Some(base) => (base.clone(), "explicit --base".into()),
                None => nemoclaw_build::changes::default_base(Path::new("."))?,
            };
            eprintln!("validation base: {base} ({reason})");
            Some(nemoclaw_build::changes::plan(Path::new("."), &base, true))
        } else {
            None
        };
        if *dry_run {
            let steps: Vec<_> = nemoclaw_build::ci::planned_steps(plan.as_ref())
                .into_iter()
                .map(nemoclaw_build::ci::Step::name)
                .collect();
            println!(
                "{}",
                serde_json::to_string_pretty(&serde_json::json!({"steps": steps, "plan": plan}))?
            );
            return Ok(());
        }
        if let Some(plan) = &plan {
            for (name, decision) in [("bundle", &plan.bundle), ("lifecycle", &plan.lifecycle)] {
                eprintln!(
                    "{name}: {} ({})",
                    if decision.run { "run" } else { "skip" },
                    decision.reason
                );
            }
        }
        let pins: Pins = serde_json::from_slice(&fs::read("versions.json")?)?;
        return run_ci::run_steps(
            &pins,
            step.as_deref(),
            partition.as_deref(),
            archive_file.as_deref(),
            run_ci::LiveInputs {
                images: images.as_deref(),
                images_commit: images_commit.as_deref(),
                hcl_cases: hcl_cases.as_deref(),
            },
            plan.as_ref(),
            executables.as_deref(),
        )
        .await;
    }
    // Assembling compiles nothing, so it needs neither the pinned toolchain
    // nor protoc; CI assembles split bundles on a runner that has neither.
    #[cfg(feature = "sdk")]
    if let Action::Bundle {
        platform,
        prebuilt: true,
    } = cli.command
    {
        let pins: Pins = serde_json::from_slice(&fs::read("versions.json")?)?;
        return bundle(&pins, &platform::select(platform, bundle::platform)?, true).await;
    }
    let pins: Pins = serde_json::from_slice(&fs::read("versions.json")?)?;

    let version = cargo().arg("--version").output()?;
    if !version.status.success()
        || !String::from_utf8(version.stdout)?.starts_with(&format!("cargo {} ", pins.rust))
    {
        return Err("build requires the pinned Rust toolchain".into());
    }
    match cli.command {
        #[cfg(feature = "sdk")]
        Action::Schema { .. }
        | Action::Docs { .. }
        | Action::Fern { .. }
        | Action::ReleaseNotes { .. } => {
            unreachable!("documentation generation returned before build tool checks")
        }
        #[cfg(feature = "sdk")]
        Action::Reseal { .. } => unreachable!("resealing returned before build tool checks"),
        Action::Ci { .. }
        | Action::ReleaseGate(..)
        | Action::ReleaseVerifyPromotion { .. }
        | Action::ReleaseMonitorPlan { .. }
        | Action::ReleasePins { .. }
        | Action::ReleaseCatalog { .. }
        | Action::ReleaseEvidence { .. }
        | Action::ReleaseMonitorVerify { .. }
        | Action::ReleaseAssess { .. }
        | Action::Images { .. }
        | Action::Changes { .. }
        | Action::SuiteTiming { .. }
        | Action::CheckGlibc { .. } => {
            unreachable!("CI, image, change, and timing commands returned before build tool checks")
        }
        #[cfg(feature = "sdk")]
        Action::Bundle { platform, .. } => {
            if !run_ci::protoc_matches(&run_ci::protoc_command(&pins.protobuf), &pins.protobuf) {
                return Err(
                    "build requires the pinned Protocol Buffers compiler; run cargo ci tools"
                        .into(),
                );
            }

            bundle(&pins, &platform::select(platform, bundle::platform)?, false).await
        }
    }
}
